import test from 'node:test';
import assert from 'node:assert/strict';
import { EventWorker, notificationsFor, Core, SqliteUnitOfWork, runtime, ConsumerRegistry, ConsumerError, EventEngine, SqliteEventStore,
  taskDependencyReadiness, migrate, migrations, openDatabase, type EventConsumer } from '../../src/index.js';
import { eventFixture, noOp, drain } from '../fixtures/event-helpers.js';
import { activeFixture, complete } from '../fixtures/helpers.js';
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('commit wake is immediate and rollback never publishes wake', t => {
  const f = eventFixture(t); let wakes = 0;
  t.after(notificationsFor(f.db).subscribe(() => wakes++));
  f.send(); assert.equal(wakes, 1);
  f.db.exec("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'write failure'); END");
  assert.throws(() => f.send(), /write failure/); assert.equal(wakes, 1);
});
test('running Worker receives local commits before its recovery scan', { timeout: 3000 }, async t => {
  const f = eventFixture(t), worker = new EventWorker(f.engine, 'immediate', notificationsFor(f.db), 60000);
  worker.start(); t.after(() => worker.stop()); await settle();
  f.send(); await settle(); await settle();
  assert.equal(f.engine.status().deliveries[0]?.status, 'SUCCEEDED');
  worker.stop();
});
test('each subscribed consumer receives once; unrelated consumer receives none', t => {
  const f = eventFixture(t, [noOp('one'), noOp('two'), noOp('unrelated', ['task.completed'])]);
  const event = f.send(); f.engine.recover(); drain(f.engine);
  assert.equal(f.engine.status().deliveries.filter(d => d.eventId === event.id).length, 2); assert.equal(f.engine.status().inboxes.length, 2);
});
test('consumer contracts and versions are explicit and cannot silently drift', t => {
  const f = eventFixture(t); assert.throws(() => f.registry.register(noOp()), /already registered/);
  const registry = new ConsumerRegistry(); registry.register(noOp('noop', ['task.completed']));
  assert.throws(() => new EventEngine(f.store, registry, f.clock).register(), /version/);
  f.registry.register(noOp('noop', ['external.message_received'], { version: '2' })); f.engine.register(); f.send(); drain(f.engine);
  assert.equal(f.engine.status().inboxes.length, 2);
});
test('external Inbox dedupes and rejects conflicting payload across reopen', t => {
  const f = eventFixture(t), first = f.send('message'); assert.deepEqual(f.send('message'), first);
  assert.throws(() => f.engine.receiveExternal({ producer: 'test', messageId: 'message', projectId: f.project.id, body: { value: 2 } }), /changed/);
  const second = openDatabase(f.path); t.after(() => second.close());
  const e = new EventEngine(new SqliteEventStore(second), f.registry, f.clock);
  assert.deepEqual(e.receiveExternal({ producer: 'test', messageId: 'message', projectId: f.project.id, body: { value: 1 } }), first);
  assert.equal(f.core.events().filter(e => e.eventType === 'external.message_received').length, 1);
});
test('consumer effects, Inbox and acknowledgement are atomic and replay cannot duplicate effects', t => {
  let calls = 0;
  const consumer: EventConsumer = { ...noOp('effect'), handle(event, ctx) { calls++; ctx.core.createProject({ name: 'Effect', repositoryPath: 'D:\\effect' }, ctx.key('create')); return { outcome: 'APPLIED', detail: event.id }; } };
  const f = eventFixture(t, [consumer]); f.send(); f.engine.recover();
  f.db.exec("CREATE TEMP TRIGGER ack_failure BEFORE UPDATE ON event_deliveries WHEN NEW.status='SUCCEEDED' BEGIN SELECT RAISE(ABORT,'ack failed'); END");
  const claim = f.engine.claim('delivery', 'A'); assert.ok(claim);
  assert.equal(f.engine.executeDelivery(claim.id, 'A', claim.leaseToken), false);
  assert.equal(f.engine.status().inboxes.length, 0); assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, 1);
  f.db.exec('DROP TRIGGER ack_failure'); f.clock.advance(100); drain(f.engine);
  const d = f.engine.status().deliveries[0]; assert.ok(d); assert.equal(d.status, 'SUCCEEDED'); assert.equal(calls, 2);
  assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, 2);
  f.engine.replay('delivery', d.id, 'operator', 'check successful replay'); drain(f.engine);
  assert.equal(calls, 2); assert.equal(f.engine.status().replays.length, 1);
});
test('expired lease is reissued and stale Worker cannot run or acknowledge', t => {
  const f = eventFixture(t); f.send(); f.engine.recover();
  const a = f.engine.claim('delivery', 'A', 10); assert.ok(a); assert.equal(f.engine.claim('delivery', 'B'), undefined);
  f.clock.advance(10); f.engine.recover(); f.clock.advance(100);
  const b = f.engine.claim('delivery', 'B'); assert.ok(b); assert.ok(b.leaseToken > a.leaseToken);
  assert.equal(f.engine.executeDelivery(b.id, 'B', b.leaseToken), true); assert.equal(f.engine.executeDelivery(a.id, 'A', a.leaseToken), false);
  assert.equal(f.engine.status().inboxes.length, 1); assert.deepEqual(f.engine.attempts('delivery', a.id).map(a => a.status), ['EXPIRED', 'SUCCEEDED']);
});
test('lease expiring during a transaction rolls business effects back', t => {
  let expire: () => void = () => undefined;
  const consumer: EventConsumer = { ...noOp('late'), handle(_e, ctx) { ctx.core.createProject({ name: 'Late', repositoryPath: 'D:\\late' }, ctx.key('late')); expire(); return { outcome: 'APPLIED', detail: 'too late' }; } };
  const f = eventFixture(t, [consumer]); expire = () => f.clock.advance(100);
  f.send(); f.engine.recover(); const d = f.engine.claim('delivery', 'A', 10); assert.ok(d);
  assert.equal(f.engine.executeDelivery(d.id, 'A', d.leaseToken), false);
  assert.equal(f.engine.status().inboxes.length, 0); assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, 1);
});
test('same aggregate is ordered, different aggregates can be claimed independently', t => {
  const f = eventFixture(t); const a1 = f.send('a1'), a2 = f.send('a2');
  const other = f.core.createProject({ name: 'Other', repositoryPath: 'D:\\other' }, 'other'); const b = f.send('b', other.id);
  f.engine.recover(); const d1 = f.engine.claim('delivery', 'W1'); assert.equal(d1?.eventId, a1.id);
  const d2 = f.engine.claim('delivery', 'W2'); assert.equal(d2?.eventId, b.id); assert.ok(d1 && d2); assert.equal(f.engine.claim('delivery', 'W3'), undefined);
  f.engine.executeDelivery(d1.id, 'W1', d1.leaseToken); assert.equal(f.engine.claim('delivery', 'W3')?.eventId, a2.id);
});
for (const kind of ['PERMANENT_ERROR', 'CONFIGURATION_ERROR', 'VALIDATION_ERROR'] as const) test(`${kind} goes directly to dead letter without retry`, t => {
  const f = eventFixture(t, [{ ...noOp('bad'), handle() { throw new ConsumerError(kind, 'bad'); } }]); f.send(); f.engine.recover(); drain(f.engine);
  assert.equal(f.engine.status().deliveries[0]?.status, 'DEAD_LETTER'); assert.equal(f.engine.status().deliveries[0]?.attemptCount, 1);
});
for (const kind of ['TRANSIENT_ERROR', 'UNKNOWN_ERROR'] as const) test(`${kind} retries finitely then requires explicit replay`, t => {
  let fail = true;
  const f = eventFixture(t, [{ ...noOp('retry'), handle() { if (fail) throw new ConsumerError(kind, 'failure'); return { outcome: 'NOOP', detail: 'fixed' }; } }]);
  f.send(); f.engine.recover(); drain(f.engine); assert.equal(f.engine.status().deliveries[0]?.status, 'RETRY');
  for (let i = 0; i < 4; i++) { f.clock.advance(10000); drain(f.engine); }
  const d = f.engine.status().deliveries[0]; assert.ok(d); assert.equal(d.status, 'DEAD_LETTER'); assert.equal(d.attemptCount, 3);
  fail = false; f.engine.replay('delivery', d.id, 'local maintainer', 'fixed handler'); drain(f.engine);
  assert.equal(f.engine.status().deliveries[0]?.status, 'SUCCEEDED'); assert.equal(f.engine.attempts('delivery', d.id).length, 4);
  assert.equal(f.engine.status().replays[0]?.reason, 'fixed handler');
});
test('a dead letter blocks only its ordered stream, not all consumers or aggregates', t => {
  const bad: EventConsumer = { ...noOp('bad'), handle() { throw new ConsumerError('PERMANENT_ERROR', 'poison'); } };
  const f = eventFixture(t, [bad, noOp('good')]); f.send('first'); f.send('second');
  const other = f.core.createProject({ name: 'Other', repositoryPath: 'D:\\other' }, 'other'); f.send('third', other.id);
  f.engine.recover(); drain(f.engine); const deliveries = f.engine.status().deliveries;
  assert.equal(deliveries.filter(d => d.consumerId === 'good:1' && d.status === 'SUCCEEDED').length, 3);
  assert.equal(deliveries.filter(d => d.consumerId === 'bad:1' && d.status === 'DEAD_LETTER').length, 2);
  assert.equal(deliveries.filter(d => d.consumerId === 'bad:1' && d.status === 'PENDING').length, 1);
});
test('Inbox repairs an inconsistent acknowledgement without rerunning business code', t => {
  const f = eventFixture(t); f.send(); f.engine.recover(); drain(f.engine);
  const d = f.engine.status().deliveries[0]; assert.ok(d); f.store.atomic(tx => tx.putDelivery({ ...d, status: 'RETRY', processedAt: null }));
  assert.equal(f.engine.recover().repaired, 1); assert.equal(f.engine.recover().repaired, 0); assert.equal(f.engine.status().deliveries[0]?.status, 'SUCCEEDED');
});
test('success without Inbox is quarantined instead of silently repeated', t => {
  const f = eventFixture(t); f.send(); f.engine.recover(); const d = f.engine.status().deliveries[0]; assert.ok(d);
  f.store.atomic(tx => tx.putDelivery({ ...d, status: 'SUCCEEDED', processedAt: f.clock.now() })); f.engine.recover();
  assert.equal(f.engine.status().deliveries[0]?.status, 'DEAD_LETTER'); assert.throws(() => f.engine.replay('delivery', d.id, 'operator', 'unsafe replay'), /Repair/);
});
test('DAG readiness follows completion automatically without manual calls or heartbeat', { timeout: 4000 }, async t => {
  const f = activeFixture(t), registry = new ConsumerRegistry(); registry.register(taskDependencyReadiness);
  const engine = new EventEngine(new SqliteEventStore(f.db), registry, runtime), worker = new EventWorker(engine, 'dag', notificationsFor(f.db), 60000);
  worker.start(); t.after(() => worker.stop()); await settle(); await settle();
  const task = (key: string) => { const found = f.core.tasks(f.version.id).find(x => x.spec.key === key); assert.ok(found); return found; };
  assert.equal(task('A').status, 'READY');
  complete(f.core, task('A')); await settle(); await settle(); assert.equal(task('B').status, 'READY'); assert.equal(task('C').status, 'READY');
  complete(f.core, task('B')); await settle(); await settle(); assert.equal(task('D').status, 'PENDING');
  complete(f.core, task('C')); await settle(); await settle(); assert.equal(task('D').status, 'READY');
  const readyEvents = f.core.events(task('D').id).filter(e => e.eventType === 'task.ready'); assert.equal(readyEvents.length, 1); assert.ok(readyEvents[0]?.causationId);
  const before = f.core.events().length; await settle(); await settle(); assert.equal(f.core.events().length, before);
  worker.stop();
});
test('Worker stop is durable and never marks leased work successful', async t => {
  const f = eventFixture(t); f.send(); f.engine.recover(); const d = f.engine.claim('delivery', 'stop-me'); assert.ok(d);
  f.engine.workerState('stop-me', 'STARTING'); f.engine.workerState('stop-me', 'STOPPED'); assert.equal(f.engine.status().deliveries[0]?.status, 'RETRY');
  const worker = new EventWorker(f.engine, 'controlled', notificationsFor(f.db), 60000);
  worker.start(); f.engine.workerState('controlled', 'STOP_REQUESTED'); await worker.stopped;
  assert.equal(f.engine.status().workers.find(w => w.id === 'controlled')?.state, 'STOPPED');
});
test('incremental migration preserves a real v1 database and events', t => {
  const f = eventFixture(t), db = openDatabase(`${f.directory}/v1.db`); t.after(() => db.close());
  migrate(db, migrations.slice(0, 1)); const core = new Core(new SqliteUnitOfWork(db), runtime);
  const p = core.createProject({ name: 'Original', repositoryPath: 'D:\\v1' }, 'original'); const events = core.events();
  migrate(db); assert.deepEqual(core.events(), events); assert.equal(core.getProject(p.id).name, 'Original'); assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations').get()?.n, migrations.length);
});
test('async consumer registration is rejected before entering a transaction', () => {
  const registry = new ConsumerRegistry(), c = { ...noOp(), handle: async () => ({ outcome: 'NOOP', detail: 'async' }) };
  assert.throws(() => registry.register(c as unknown as EventConsumer), /synchronous/);
});
test('recovery recreates a missing Delivery and preserves its successful Inbox', t => {
  const f = eventFixture(t); const e = f.send(); f.engine.recover(); drain(f.engine);
  f.db.prepare('DELETE FROM event_deliveries WHERE event_id=?').run(e.id);
  const result = f.engine.recover(); assert.ok(result.repaired >= 1);
  assert.equal(f.engine.status().deliveries.length, 1); assert.equal(f.engine.status().deliveries[0]?.status, 'SUCCEEDED'); assert.equal(f.engine.status().inboxes.length, 1);
});
test('external Inbox failure rolls back its event and the same message can be retried', t => {
  const f = eventFixture(t), before = f.core.events().length;
  f.db.exec("CREATE TEMP TRIGGER external_failure BEFORE INSERT ON external_inbox BEGIN SELECT RAISE(ABORT,'external write failure'); END");
  assert.throws(() => f.send('retry-ingress'), /external write/); assert.equal(f.core.events().length, before);
  f.db.exec('DROP TRIGGER external_failure'); const event = f.send('retry-ingress'); assert.deepEqual(f.send('retry-ingress'), event);
});
test('heartbeat cannot overwrite a pending stop request and Worker identities cannot be reused', t => {
  const f = eventFixture(t); f.engine.workerState('unique', 'STARTING'); f.engine.workerState('unique', 'STOP_REQUESTED');
  f.engine.workerState('unique', 'RUNNING'); assert.equal(f.engine.status().workers[0]?.state, 'STOP_REQUESTED');
  f.engine.workerState('unique', 'STOPPED'); assert.throws(() => f.engine.workerState('unique', 'STARTING'), /single-use/);
});
test('cross-connection commits are discovered by fallback scan without local wake', { timeout: 3000 }, async t => {
  const f = eventFixture(t), worker = new EventWorker(f.engine, 'cross-connection', notificationsFor(f.db), 20);
  const other = openDatabase(f.path); t.after(() => other.close());
  worker.start(); await settle();
  const producer = new EventEngine(new SqliteEventStore(other), f.registry, runtime);
  producer.receiveExternal({ producer: 'test', messageId: 'remote', projectId: f.project.id, body: null });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.engine.status().deliveries[0]?.status, 'SUCCEEDED'); worker.stop();
});
test('obsolete plan events do not wake cancelled historical tasks', t => {
  const f = activeFixture(t, ['A']); const v2 = f.core.createVersion(f.plan.id, f.version.id, {
    requirements: ['R1'], tasks: [{ key: 'B', title: 'B', requirementIds: ['R1'], expectedOutputs: ['out'], requiredChecks: [], reviewerRequired: false }], dependencies: [], milestones: [],
  }, 'v2');
  f.core.approveVersion(v2.id, 1, v2.contentHash, 'owner', 'approve-v2'); f.core.activateVersion(v2.id, f.version.id, 'active-v2');
  const registry = new ConsumerRegistry(); registry.register(taskDependencyReadiness);
  const engine = new EventEngine(new SqliteEventStore(f.db), registry, runtime); engine.recover(); drain(engine);
  assert.equal(f.core.tasks(f.version.id)[0]?.status, 'CANCELLED'); assert.equal(f.core.tasks(v2.id)[0]?.status, 'READY');
});
test('event committed between recovery scan and reconciliation is not double-materialized', t => {
  const f = eventFixture(t); f.send('before'); let transactions = 0;
  const store = { atomic: f.store.atomic.bind(f.store) };
  const original = store.atomic;
  store.atomic = body => { transactions++; if (transactions === 4) f.send('between'); return original(body); };
  const engine = new EventEngine(store, f.registry, f.clock); engine.recover(); drain(engine);
  assert.equal(engine.status().deliveries.length, 2); assert.equal(engine.status().inboxes.length, 2);
});
test('causation depth limit terminates a self-producing consumer instead of creating an event storm', t => {
  const c: EventConsumer = { ...noOp('loop', ['project.created']), handle(_e, ctx) {
    ctx.core.createProject({ name: 'Recursive', repositoryPath: 'D:\\loop' }, ctx.key('loop')); return { outcome: 'APPLIED', detail: 'created' };
  } };
  const f = eventFixture(t, [c]), engine = new EventEngine(f.store, f.registry, f.clock, () => 0.5, 3);
  engine.recover(); drain(engine);
  assert.equal(engine.status().deliveries.filter(d => d.status === 'DEAD_LETTER').length, 1);
  assert.ok(f.core.events().length <= 5); const before = f.core.events().length; drain(engine); assert.equal(f.core.events().length, before);
});
