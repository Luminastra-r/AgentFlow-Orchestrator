import { isHealthControlConsumer } from '../security/health-control-authority.js';
import { z } from 'zod';
import { Core } from '../core.js';
import { DomainEventSchema, Id, Key, Text, Utc, type DomainEvent } from '../../domain/models.js';
import { ensure, DomainError } from '../../domain/errors.js';
import { addMs, classify, consumerId, ResultSchema, retryDelay, TimerSpecSchema, type ConsumerResult,
  type Delivery, type Job, type JobKind, type Timer, type TimerSpec } from '../../domain/event/engine.js';
import type { EngineTransaction, EventStore } from '../../ports/event-store.js';
import type { Runtime } from '../../ports/unit-of-work.js';
import type { ConsumerRegistry } from './consumer.js';

export class EventEngine {
  private readonly recoveryHooks=new Set<()=>void>();
  hasRecoveryHook(hook:()=>void){return this.recoveryHooks.has(hook)||this.beforeRecovery===hook;}
  addRecoveryHook(hook:()=>void){this.recoveryHooks.add(hook);return ()=>{this.recoveryHooks.delete(hook);};}
  constructor(readonly store: EventStore, readonly registry: ConsumerRegistry, readonly runtime: Runtime, private readonly random: () => number = Math.random, readonly maxCausalDepth = 32, private readonly beforeRecovery?:()=>void) {
    ensure(Number.isInteger(maxCausalDepth) && maxCausalDepth > 0 && maxCausalDepth <= 1000, 'INVALID_CAUSAL_LIMIT', 'Causal depth must be 1..1000');
  }

  register(): void {
    this.store.atomic(tx => {
      for (const consumer of this.registry.list()) {
        const id = consumerId(consumer.spec), fingerprint = this.runtime.hash(consumer.spec), existing = tx.consumers().find(c => c.id === id);
        ensure(!existing || existing.fingerprint === fingerprint, 'CONSUMER_CONFIGURATION_CHANGED', 'Change the consumer version when changing its contract');
        if (!existing) tx.putConsumer({ id, spec: consumer.spec, fingerprint, cursor: 0, createdAt: this.runtime.now(), updatedAt: this.runtime.now() });
      }
    });
  }
  discover(batchSize = 256): number {
    ensure(Number.isInteger(batchSize) && batchSize > 0 && batchSize <= 10000, 'INVALID_BATCH', 'Batch size must be 1..10000');
    return this.store.atomic(tx => {
      let scanned = 0;
      const loaded = new Set(this.registry.list().map(c => consumerId(c.spec)));
      for (const record of tx.consumers().filter(c => loaded.has(c.id))) {
        const page = tx.eventPage(record.cursor, batchSize);
        for (const { event } of page) if (record.spec.eventTypes.includes(event.eventType)) {
          const now = this.runtime.now();
          tx.putDelivery({ ...this.baseJob(now, record.spec.retry), eventId: event.id, consumerId: record.id, aggregateId: event.aggregateId, aggregateSequence: event.aggregateSequence });
        }
        const last = page.at(-1);
        if (last) tx.putConsumer({ ...record, cursor: last.row, updatedAt: this.runtime.now() });
        scanned += page.length;
      }
      return scanned;
    });
  }
  private baseJob(now: string, retry: Job['retry']) {
    return { id: this.runtime.id(), status: 'PENDING' as const, attemptCount: 0, replayCount: 0, availableAt: now,
      leaseOwner: null, leaseToken: 0, leaseExpiresAt: null, lastError: null, errorKind: null, processedAt: null, createdAt: now, updatedAt: now, retry };
  }
  private putJob(tx: EngineTransaction, kind: JobKind, job: Job): void {
    if (kind === 'delivery' && 'eventId' in job) tx.putDelivery(job);
    else if (kind === 'timer' && 'spec' in job) tx.putTimer(job);
    else throw new DomainError('INVALID_JOB', 'Job kind mismatch');
  }
  private getJob(tx: EngineTransaction, kind: JobKind, id: string): Job { return kind === 'delivery' ? tx.delivery(id) : tx.timer(id); }
  claim(kind: 'delivery', owner: string, leaseMs?: number): Delivery | undefined;
  claim(kind: 'timer', owner: string, leaseMs?: number): Timer | undefined;
  claim(kind: JobKind, owner: string, leaseMs = 30000): Job | undefined {
    Text.parse(owner); ensure(Number.isInteger(leaseMs) && leaseMs > 0 && leaseMs <= 3600000, 'INVALID_LEASE', 'Lease must be 1..3600000ms');
    return this.store.atomic(tx => {
      const now = this.runtime.now();
      const job = kind === 'delivery' ? tx.nextDelivery(this.registry.list().map(c => consumerId(c.spec)), now) : tx.nextTimer(now);
      if (!job) return undefined;
      ensure(job.attemptCount < job.retry.maxAttempts, 'ATTEMPTS_EXHAUSTED', 'Job requires recovery before claim');
      const next = { ...job, status: 'LEASED' as const, attemptCount: job.attemptCount + 1, leaseOwner: owner, leaseToken: job.leaseToken + 1, leaseExpiresAt: addMs(now, leaseMs), updatedAt: now };
      this.putJob(tx, kind, next);
      tx.putAttempt({ id: this.runtime.id(), kind, jobId: job.id, token: next.leaseToken, owner, attemptNumber: next.attemptCount, replayCount: next.replayCount,
        startedAt: now, finishedAt: null, status: 'CLAIMED', errorKind: null, error: null }); return next;
    });
  }
  private assertLease(job: Job, owner: string, token: number): void {
    ensure(job.status === 'LEASED' && job.leaseOwner === owner && job.leaseToken === token && job.leaseExpiresAt && job.leaseExpiresAt > this.runtime.now(), 'STALE_LEASE', 'Worker lease is stale');
  }
  private finishAttempt(tx: EngineTransaction, kind: JobKind, job: Job, status: 'SUCCEEDED' | 'FAILED' | 'EXPIRED' | 'RELEASED', errorKind: Job['errorKind'], error: string | null): void {
    const attempt = tx.attempts(kind, job.id).find(a => a.token === job.leaseToken);
    ensure(attempt && attempt.status === 'CLAIMED', 'INVALID_ATTEMPT', 'Current attempt is missing or already settled');
    tx.putAttempt({ ...attempt, status, errorKind, error, finishedAt: this.runtime.now() });
  }
  executeDelivery(id: string, owner: string, token: number): boolean {
    try {
      this.store.atomic(tx => {
        const job = tx.delivery(Id.parse(id)); this.assertLease(job, owner, token);
        const prior = tx.inbox(job.eventId, job.consumerId);
        if (!prior) {
          const event = tx.event(job.eventId), consumer = this.registry.get(job.consumerId);
          let ancestor = event, depth = 0;
          const ancestors = new Set([event.id]);
          while (ancestor.causationId) {
            ensure(++depth <= this.maxCausalDepth && !ancestors.has(ancestor.causationId), 'EVENT_LOOP', 'Event causation cycle or depth limit reached');
            ancestors.add(ancestor.causationId); ancestor = tx.event(ancestor.causationId);
          }
          ensure(consumer.spec.eventTypes.includes(event.eventType), 'SUBSCRIPTION_MISMATCH', 'Consumer did not subscribe to this event');
          const result = consumer.handle(event, { core: new Core(tx.application, this.runtime, event), application: tx.application, deliveryId: job.id, leaseToken: token,
            key: action => `consumer/${consumer.spec.name}/${event.id}/${Key.parse(action)}` });
          ensure(!(result instanceof Promise), 'ASYNC_CONSUMER', 'Consumers cannot await inside a transaction');
          const parsed = ResultSchema.parse(result);
          tx.putInbox({ id: this.runtime.id(), eventId: job.eventId, consumerId: job.consumerId, result: parsed, processedAt: this.runtime.now() });
        }
        this.assertLease(job, owner, token);
        this.finishAttempt(tx, 'delivery', job, 'SUCCEEDED', null, null);
        tx.putDelivery({ ...job, status: 'SUCCEEDED', processedAt: this.runtime.now(), leaseOwner: null, leaseExpiresAt: null, updatedAt: this.runtime.now() });
      }); return true;
    } catch (error) {
      if (error instanceof DomainError && error.code === 'STALE_LEASE') return false;
      return this.fail('delivery', id, owner, token, error);
    }
  }
  private fail(kind: JobKind, id: string, owner: string, token: number, error: unknown): false {
    this.store.atomic(tx => {
      const job = this.getJob(tx, kind, id);
      if (job.status !== 'LEASED' || job.leaseOwner !== owner || job.leaseToken !== token || !job.leaseExpiresAt || job.leaseExpiresAt <= this.runtime.now()) return;
      this.failIn(tx, kind, job, error, 'FAILED');
    }); return false;
  }
  private failIn(tx: EngineTransaction, kind: JobKind, job: Job, error: unknown, attemptStatus: 'FAILED' | 'EXPIRED' | 'RELEASED'): void {
    const e = classify(error), retry = ['TRANSIENT_ERROR', 'UNKNOWN_ERROR'].includes(e.kind) && job.attemptCount < job.retry.maxAttempts;
    const now = this.runtime.now();
    this.finishAttempt(tx, kind, job, attemptStatus, e.kind, e.message || 'Unknown failure');
    this.putJob(tx, kind, { ...job, status: retry ? 'RETRY' : 'DEAD_LETTER', availableAt: retry ? addMs(now, retryDelay(job.retry, job.attemptCount, this.random)) : now,
      leaseOwner: null, leaseExpiresAt: null, lastError: e.message || 'Unknown failure', errorKind: e.kind, updatedAt: now });
  }
  createTimer(input: TimerSpec): Timer {
    const spec = TimerSpecSchema.parse(input), fingerprint = this.runtime.hash(spec);
    return this.store.atomic(tx => {
      const existing = tx.timers().find(t => t.spec.dedupeKey === spec.dedupeKey);
      if (existing) { ensure(existing.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Timer dedupe key has different content'); return existing; }
      tx.repositories.projects.get(spec.projectId);
      const now = this.runtime.now(), timer: Timer = { ...this.baseJob(now, spec.retry), availableAt: spec.dueAt, spec, fingerprint, revision: 1, firedEventId: null };
      tx.putTimer(timer); return timer;
    });
  }
  changeTimer(id: string, expectedRevision: number, dueAt: string | null): Timer {
    Id.parse(id); if (dueAt !== null) Utc.parse(dueAt);
    return this.store.atomic(tx => {
      const timer = tx.timer(id); ensure(timer.revision === expectedRevision, 'CONFLICT', 'Timer revision changed');
      ensure(!['SUCCEEDED', 'CANCELLED', 'DEAD_LETTER'].includes(timer.status), 'TERMINAL_TIMER', 'Timer cannot be changed');
      if (timer.status === 'LEASED') this.finishAttempt(tx, 'timer', timer, 'RELEASED', null, 'Timer rescheduled or cancelled');
      const next: Timer = { ...timer, spec: { ...timer.spec, dueAt: dueAt ?? timer.spec.dueAt }, status: dueAt === null ? 'CANCELLED' : 'PENDING',
        availableAt: dueAt ?? timer.availableAt, leaseOwner: null, leaseExpiresAt: null, leaseToken: timer.leaseToken + 1,
        revision: timer.revision + 1, attemptCount: 0, updatedAt: this.runtime.now() };
      tx.putTimer(next); return next;
    });
  }
  fireTimer(id: string, owner: string, token: number): boolean {
    try {
      this.store.atomic(tx => {
        const timer = tx.timer(Id.parse(id)); this.assertLease(timer, owner, token);
        ensure(timer.spec.dueAt <= this.runtime.now(), 'TIMER_NOT_DUE', 'Timer is not due');
        const now = this.runtime.now(), eventId = this.runtime.id();
        const event = DomainEventSchema.parse({ id: eventId, eventType: timer.spec.timerType === 'task_timeout' ? 'task.timeout' : `timer.${timer.spec.timerType}`,
          aggregateType: timer.spec.aggregateType, aggregateId: timer.spec.aggregateId, projectId: timer.spec.projectId, runId: timer.spec.runId, planVersionId: timer.spec.planVersionId,
          aggregateSequence: tx.repositories.events.nextSequence(timer.spec.aggregateId), payload: { kind: 'timer', timerId: timer.id, timerType: timer.spec.timerType, body: timer.spec.payload },
          occurredAt: now, recordedAt: now, idempotencyKey: `timer/${timer.id}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: `timer/${timer.id}`, causationId: null });
        tx.repositories.events.append(event);
        this.assertLease(timer, owner, token);
        this.finishAttempt(tx, 'timer', timer, 'SUCCEEDED', null, null);
        tx.putTimer({ ...timer, status: 'SUCCEEDED', firedEventId: eventId, processedAt: now, leaseOwner: null, leaseExpiresAt: null, updatedAt: now });
      }); return true;
    } catch (error) { if (error instanceof DomainError && error.code === 'STALE_LEASE') return false; return this.fail('timer', id, owner, token, error); }
  }
  receiveExternal(input: { producer: string; messageId: string; projectId: string; body: unknown }): DomainEvent {
    const message = z.strictObject({ producer: Key, messageId: Text, projectId: Id, body: z.json() }).parse(input);
    return this.store.atomic(tx => {
      const fingerprint = this.runtime.hash(message), prior = tx.external(message.producer, message.messageId);
      if (prior) { ensure(prior.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'External message content changed'); return tx.event(prior.eventId); }
      tx.repositories.projects.get(message.projectId);
      const now = this.runtime.now(), event = DomainEventSchema.parse({ id: this.runtime.id(), eventType: 'external.message_received', aggregateType: 'project', aggregateId: message.projectId,
        projectId: message.projectId, runId: null, planVersionId: null, aggregateSequence: tx.repositories.events.nextSequence(message.projectId),
        payload: { kind: 'external', producer: message.producer, messageId: message.messageId, body: message.body }, occurredAt: now, recordedAt: now,
        idempotencyKey: `external/${fingerprint}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: `external/${fingerprint}`, causationId: null });
      tx.repositories.events.append(event); tx.putExternal({ producer: message.producer, messageId: message.messageId, fingerprint, eventId: event.id, receivedAt: now }); return event;
    });
  }
  replay(kind: JobKind, id: string, source: string, reason: string): void {
    Id.parse(id); Text.parse(source); Text.parse(reason);
    this.store.atomic(tx => {
      const job = this.getJob(tx, kind, id);
      ensure(job.status === 'DEAD_LETTER' || job.status === 'SUCCEEDED', 'REPLAY_NOT_ALLOWED', 'Only dead or completed records may be explicitly replayed');
      const count = job.replayCount + 1, now = this.runtime.now();
      tx.putReplay({ id: this.runtime.id(), kind, jobId: id, source, reason, requestedAt: now, previousStatus: job.status, replayCount: count });
      if (job.status === 'SUCCEEDED') { this.putJob(tx, kind, { ...job, replayCount: count }); return; }
      ensure(!(job.processedAt && job.errorKind === 'CONFIGURATION_ERROR'), 'INCONSISTENT_INBOX', 'Repair missing Inbox evidence before replaying an uncertain success');
      this.putJob(tx, kind, { ...job, status: 'PENDING', attemptCount: 0, replayCount: count, availableAt: now, leaseOwner: null, leaseExpiresAt: null, updatedAt: now });
    });
  }
  recover(): { scanned: number; repaired: number } {
    this.beforeRecovery?.();
    for(const hook of this.recoveryHooks)hook();
    this.register();
    let scanned = 0, batch = 0;
    do { batch = this.discover(); scanned += batch; } while (batch > 0);
    const repaired = this.store.atomic(tx => {
      let count = 0;
      for (const consumer of this.registry.list()) {
        const id = consumerId(consumer.spec);
        for (const event of tx.missingDeliveries(id, consumer.spec.eventTypes)) {
          tx.putDelivery({ ...this.baseJob(this.runtime.now(), consumer.spec.retry), eventId: event.id, consumerId: id, aggregateId: event.aggregateId, aggregateSequence: event.aggregateSequence }); count++;
        }
      }
      for (const job of tx.deliveries()) {
        const inbox = tx.inbox(job.eventId, job.consumerId);
        if (inbox && job.status !== 'SUCCEEDED') {
          if (job.status === 'LEASED') this.finishAttempt(tx, 'delivery', job, 'SUCCEEDED', null, null);
          tx.putDelivery({ ...job, status: 'SUCCEEDED', processedAt: inbox.processedAt, leaseOwner: null, leaseExpiresAt: null, updatedAt: this.runtime.now() }); count++;
        } else if (!inbox && job.status === 'SUCCEEDED') {
          tx.putDelivery({ ...job, status: 'DEAD_LETTER', lastError: 'Successful delivery is missing Inbox; manual investigation required', errorKind: 'CONFIGURATION_ERROR', updatedAt: this.runtime.now() }); count++;
        } else if (job.status === 'LEASED' && job.leaseExpiresAt && job.leaseExpiresAt <= this.runtime.now()) {
          this.failIn(tx, 'delivery', job, new Error('Delivery lease expired'), 'EXPIRED'); count++;
        }
      }
      for (const job of tx.timers()) if (job.status === 'LEASED' && job.leaseExpiresAt && job.leaseExpiresAt <= this.runtime.now()) {
        this.failIn(tx, 'timer', job, new Error('Timer lease expired'), 'EXPIRED'); count++;
      }
      return count;
    }); return { scanned, repaired };
  }
  tick(owner: string, limit = 64): number {
    const scanned = this.discover(); let work = 0;
    for (; work < limit; work++) {
      const timer = this.claim('timer', owner);
      if (timer) { this.fireTimer(timer.id, owner, timer.leaseToken); continue; }
      const delivery = this.claim('delivery', owner);
      if (!delivery) break;
      this.executeDelivery(delivery.id, owner, delivery.leaseToken);
    }
    return work || (scanned > 0 ? 1 : 0);
  }
  status() { return this.store.atomic(tx => ({ deliveries: tx.deliveries(), timers: tx.timers(), consumers: tx.consumers(), workers: tx.workers(), inboxes: tx.inboxes(), replays: tx.replays() })); }
  attempts(kind: JobKind, id: string) { return this.store.atomic(tx => tx.attempts(kind, Id.parse(id))); }
  result(id: string): ConsumerResult | undefined { return this.store.atomic(tx => { const d = tx.delivery(Id.parse(id)); return tx.inbox(d.eventId, d.consumerId)?.result; }); }
  nextWake(): string | null { return this.store.atomic(tx => tx.nextWake(this.registry.list().map(c => consumerId(c.spec)))); }
  workerState(id: string, state: 'STARTING' | 'RUNNING' | 'STOP_REQUESTED' | 'STOPPED', error: string | null = null): void {
    Text.parse(id);
    this.store.atomic(tx => {
      const now = this.runtime.now(), prior = tx.workers().find(w => w.id === id);
      if(state==='STARTING')tx.assertRuntimeWorker?.(this.registry.list().length>0&&this.registry.list().every(isHealthControlConsumer),this);
      if (state === 'STARTING') ensure(!prior, 'WORKER_EXISTS', 'Worker identity is single-use; use a new identity');
      const effectiveState = state === 'RUNNING' && prior?.state === 'STOP_REQUESTED' ? 'STOP_REQUESTED' : state;
      tx.putWorker({ id, state: effectiveState, startedAt: prior?.startedAt ?? now, lastSeenAt: now, lastError: error });
      if (state === 'STOPPED') for (const [kind, jobs] of [['delivery', tx.deliveries()], ['timer', tx.timers()]] as const)
        for (const job of jobs) if (job.status === 'LEASED' && job.leaseOwner === id) this.failIn(tx, kind, job, new Error('Worker stopped before execution'), 'RELEASED');
    });
  }
}
