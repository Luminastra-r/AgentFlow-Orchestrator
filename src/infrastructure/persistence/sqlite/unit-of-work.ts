import { checkSecurityWrite, SecurityGateBlocked, RuntimeSecurity } from '../../../application/security/runtime-security.js';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { AcceptanceSchema, DomainEventSchema, MilestoneSchema, PlanSchema, PlanVersionSchema, ProjectSchema, RunSchema, TaskSchema, TransitionSchema } from '../../../domain/models.js';
import { ensure } from '../../../domain/errors.js';
import { canonical } from '../../../domain/serialization.js';
import type { Repositories, Repository, UnitOfWork } from '../../../ports/unit-of-work.js';
import { notificationsFor } from './wake.js';

export class SqliteUnitOfWork implements UnitOfWork {
  databaseBinding(){return this.db;}
  constructor(private readonly db: DatabaseSync) {}
  transaction<T>(body: (repositories: Repositories) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let active = true;
    let eventsWritten = false;
    const assertActive = (): void => ensure(active, 'TRANSACTION_CLOSED', 'Repository escaped its transaction');
    const repository = <TEntity extends { readonly id: string }>(table: string, schema: z.ZodType<TEntity>): Repository<TEntity> => ({
      get: id => {
        assertActive(); const row = this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id);
        ensure(row && typeof row.data === 'string', 'NOT_FOUND', `${table} ${id} not found`);
        return schema.parse(JSON.parse(row.data) as unknown);
      },
      list: () => { assertActive(); return this.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(row => {
        ensure(typeof row.data === 'string', 'CORRUPT_ROW', 'Invalid entity encoding'); return schema.parse(JSON.parse(row.data) as unknown);
      }); },
      insert: entity => { assertActive(); const parsed = schema.parse(entity); checkSecurityWrite(this.db,table,parsed); this.db.prepare(`INSERT INTO ${table}(id,data) VALUES (?,?)`).run(parsed.id, canonical(parsed)); },
      replace: (entity, expected) => {
        assertActive(); const parsed = schema.parse(entity);
        checkSecurityWrite(this.db,table,parsed);
        const result = this.db.prepare(`UPDATE ${table} SET data=? WHERE id=? AND json_extract(data,'$.rowVersion')=?`).run(canonical(parsed), parsed.id, expected);
        ensure(result.changes === 1, 'CONFLICT', 'Entity row version changed');
      },
    });
    const projects = repository('projects', ProjectSchema), runs = repository('runs', RunSchema), plans = repository('plans', PlanSchema);
    const versions = repository('plan_versions', PlanVersionSchema), tasks = repository('tasks', TaskSchema);
    const events = repository('events', DomainEventSchema);
    const repos: Repositories = {
      projects, runs, plans, versions, tasks, milestones: repository('milestones', MilestoneSchema),
      transitions: repository('task_state_transitions', TransitionSchema), acceptances: repository('task_acceptances', AcceptanceSchema),
      events: {
        append: event => { events.insert(event); eventsWritten = true; },
        list: aggregateId => events.list().filter(e => aggregateId === undefined || e.aggregateId === aggregateId),
        nextSequence: aggregateId => { assertActive(); const value = this.db.prepare('SELECT COALESCE(MAX(aggregate_sequence),0)+1 AS seq FROM events WHERE aggregate_id=?').get(aggregateId)?.seq;
          ensure(typeof value === 'number', 'CORRUPT_ROW', 'Invalid sequence'); return value; },
      },
      receipts: {
        get: key => { assertActive(); const row = this.db.prepare('SELECT fingerprint,result FROM command_receipts WHERE key=?').get(key);
          if (!row) return undefined;
          ensure(typeof row.fingerprint === 'string' && typeof row.result === 'string', 'CORRUPT_ROW', 'Invalid receipt');
          return { key, fingerprint: row.fingerprint, result: JSON.parse(row.result) as unknown }; },
        insert: receipt => { assertActive(); this.db.prepare('INSERT INTO command_receipts VALUES (?,?,?)').run(receipt.key, receipt.fingerprint, canonical(receipt.result)); },
      },
      replaceDependencies: version => {
        assertActive(); const ids = new Map(tasks.list().filter(t => t.planVersionId === version.id).map(t => [t.spec.key, t.id]));
        this.db.prepare('DELETE FROM task_dependencies WHERE plan_version_id=?').run(version.id);
        const insert = this.db.prepare('INSERT INTO task_dependencies VALUES (?,?,?,?)');
        for (const edge of version.snapshot.dependencies) {
          const from = ids.get(edge.predecessor), to = ids.get(edge.successor);
          ensure(from && to, 'MISSING_TASK', 'Dependency tasks missing'); insert.run(version.id, from, to, edge.kind);
        }
      },
    };
    try {
      const result = body(repos);
      ensure(!(result instanceof Promise), 'ASYNC_TRANSACTION', 'Transaction callbacks must be synchronous');
      this.db.exec('COMMIT'); active = false;
      if (eventsWritten) notificationsFor(this.db).notify();
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); if(error instanceof SecurityGateBlocked)new RuntimeSecurity(this.db).recordBlocked(error); throw error; }
    finally { active = false; }
  }
}
