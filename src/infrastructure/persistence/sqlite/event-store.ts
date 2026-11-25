import { assertHostEngine } from '../../../application/security/live-host.js';
import { validateUnattended } from '../../../application/security/unattended.js';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { DomainEventSchema } from '../../../domain/models.js';
import { AttemptSchema, ConsumerRecordSchema, DeliverySchema, ExternalSchema, InboxSchema, ReplaySchema, TimerSchema, WorkerSchema } from '../../../domain/event/engine.js';
import { ensure } from '../../../domain/errors.js';
import { canonical } from '../../../domain/serialization.js';
import type { EngineTransaction, EventStore } from '../../../ports/event-store.js';
import type { UnitOfWork } from '../../../ports/unit-of-work.js';
import { SqliteUnitOfWork } from './unit-of-work.js';
import { notificationsFor } from './wake.js';

export class SqliteEventStore implements EventStore {
  databaseBinding(){return this.db;}
  constructor(private readonly db: DatabaseSync) {}
  atomic<T>(body: (tx: EngineTransaction) => T): T {
    let shouldWake = false;
    const result = new SqliteUnitOfWork(this.db).transaction(repositories => {
      let active = true;
      const check = (): void => ensure(active, 'TRANSACTION_CLOSED', 'Event repository escaped transaction');
      const parse = <TValue>(row: Record<string, unknown> | undefined, schema: z.ZodType<TValue>): TValue => {
        check(); ensure(row && typeof row.data === 'string', 'NOT_FOUND', 'Event engine record not found');
        return schema.parse(JSON.parse(row.data) as unknown);
      };
      const all = <TValue>(table: string, schema: z.ZodType<TValue>): TValue[] => {
        check(); return this.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(row => parse(row, schema));
      };
      const get = <TValue>(table: string, id: string, schema: z.ZodType<TValue>): TValue => { check(); return parse(this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id), schema); };
      const put = <TValue extends { id: string }>(table: string, value: TValue, schema: z.ZodType<TValue>, append = false): void => {
        check(); const v = schema.parse(value);
        this.db.prepare(`INSERT INTO ${table}(id,data) VALUES (?,?) ${append ? '' : 'ON CONFLICT(id) DO UPDATE SET data=excluded.data'}`).run(v.id, canonical(v));
      };
      const application: UnitOfWork = { transaction: callback => { check(); return callback(repositories); } };
      const tx: EngineTransaction = {
        assertRuntimeWorker:(healthOnly,engine)=>{if(healthOnly)return;for(const r of this.db.prepare('SELECT project_id FROM runtime_execution_contexts').all()){validateUnattended(this.db,String(r.project_id));assertHostEngine(this.db,String(r.project_id),engine);}},
        application, repositories,
        event: id => get('events', id, DomainEventSchema),
        missingDeliveries: (id, types) => {
          check(); if (!types.length) return [];
          return this.db.prepare(`SELECT e.data FROM events e WHERE e.event_type IN (${types.map(() => '?').join(',')})
            AND e.rowid <= (SELECT json_extract(data,'$.cursor') FROM event_consumers WHERE id=?)
            AND NOT EXISTS (SELECT 1 FROM event_deliveries d WHERE d.event_id=e.id AND d.consumer_id=?) ORDER BY e.rowid`)
            .all(...types, id, id).map(row => parse(row, DomainEventSchema));
        },
        eventPage: (after, limit) => {
          check(); return this.db.prepare('SELECT rowid AS source_row,data FROM events WHERE rowid>? ORDER BY rowid LIMIT ?').all(after, limit)
            .map(row => { ensure(typeof row.source_row === 'number', 'INVALID_CURSOR', 'Event cursor is invalid'); return { row: row.source_row, event: parse(row, DomainEventSchema) }; });
        },
        consumers: () => all('event_consumers', ConsumerRecordSchema), putConsumer: r => put('event_consumers', r, ConsumerRecordSchema),
        delivery: id => get('event_deliveries', id, DeliverySchema), deliveries: () => all('event_deliveries', DeliverySchema),
        putDelivery: r => put('event_deliveries', r, DeliverySchema),
        nextDelivery: (ids, now) => {
          check(); if (!ids.length) return undefined;
          const row = this.db.prepare(`SELECT d.data FROM event_deliveries d JOIN events e ON e.id=d.event_id JOIN event_consumers c ON c.id=d.consumer_id
            WHERE d.consumer_id IN (${ids.map(() => '?').join(',')}) AND d.status IN ('PENDING','RETRY') AND d.available_at<=?
            AND (json_extract(c.data,'$.spec.ordered')=0 OR NOT EXISTS (
              SELECT 1 FROM event_deliveries previous
              WHERE previous.consumer_id=d.consumer_id AND previous.aggregate_id=d.aggregate_id AND previous.aggregate_sequence<d.aggregate_sequence
              AND previous.status<>'SUCCEEDED'))
            ORDER BY d.available_at,e.rowid,d.rowid LIMIT 1`).get(...ids, now);
          return row ? parse(row, DeliverySchema) : undefined;
        },
        timers: () => all('timers', TimerSchema), timer: id => get('timers', id, TimerSchema), putTimer: r => { put('timers', r, TimerSchema); shouldWake = true; },
        nextTimer: now => { check(); const row = this.db.prepare("SELECT data FROM timers WHERE status IN ('PENDING','RETRY') AND available_at<=? ORDER BY available_at,rowid LIMIT 1").get(now); return row ? parse(row, TimerSchema) : undefined; },
        attempts: (kind, id) => { check(); return this.db.prepare('SELECT data FROM engine_attempts WHERE kind=? AND job_id=? ORDER BY token').all(kind, id).map(row => parse(row, AttemptSchema)); },
        putAttempt: r => put('engine_attempts', r, AttemptSchema),
        inbox: (eventId, consumerId) => { check(); const row = this.db.prepare('SELECT data FROM consumer_inbox WHERE event_id=? AND consumer_id=?').get(eventId, consumerId); return row ? parse(row, InboxSchema) : undefined; },
        putInbox: r => put('consumer_inbox', r, InboxSchema, true), inboxes: () => all('consumer_inbox', InboxSchema),
        putReplay: r => { put('engine_replays', r, ReplaySchema, true); shouldWake = true; }, replays: () => all('engine_replays', ReplaySchema),
        external: (producer, messageId) => { check(); const row = this.db.prepare('SELECT data FROM external_inbox WHERE producer=? AND message_id=?').get(producer, messageId); return row ? parse(row, ExternalSchema) : undefined; },
        putExternal: r => { check(); const v = ExternalSchema.parse(r); this.db.prepare('INSERT INTO external_inbox(producer,message_id,data) VALUES (?,?,?)').run(v.producer, v.messageId, canonical(v)); },
        workers: () => all('event_workers', WorkerSchema), putWorker: r => { put('event_workers', r, WorkerSchema); if (r.state === 'STOP_REQUESTED') shouldWake = true; },
        nextWake: ids => {
          check(); const timer = this.db.prepare("SELECT MIN(available_at) due FROM timers WHERE status IN ('PENDING','RETRY')").get()?.due;
          if (!ids.length) return typeof timer === 'string' ? timer : null;
          const delivery = this.db.prepare(`SELECT MIN(d.available_at) due FROM event_deliveries d JOIN events e ON e.id=d.event_id JOIN event_consumers c ON c.id=d.consumer_id
            WHERE d.consumer_id IN (${ids.map(() => '?').join(',')}) AND d.status IN ('PENDING','RETRY')
            AND (json_extract(c.data,'$.spec.ordered')=0 OR NOT EXISTS (SELECT 1 FROM event_deliveries p
            WHERE p.consumer_id=d.consumer_id AND p.aggregate_id=d.aggregate_id AND p.aggregate_sequence<d.aggregate_sequence AND p.status<>'SUCCEEDED'))`).get(...ids)?.due;
          const candidates = [timer, delivery].filter((v): v is string => typeof v === 'string').sort(); return candidates[0] ?? null;
        },
      };
      try { return body(tx); } finally { active = false; }
    });
    if (shouldWake) notificationsFor(this.db).notify();
    return result;
  }
}
