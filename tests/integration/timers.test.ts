import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEngine, SqliteEventStore, openDatabase, type TimerSpec, type Timer } from '../../src/index.js';
import { eventFixture, drain } from '../fixtures/event-helpers.js';

const make = (f: ReturnType<typeof eventFixture>, timerType: TimerSpec['timerType'] = 'scheduled_check'): Timer => f.engine.createTimer({
  timerType, dueAt: f.clock.now(), dedupeKey: `timer-${timerType}`, projectId: f.project.id, runId: null, planVersionId: null,
  aggregateType: 'project', aggregateId: f.project.id, payload: { check: 'local' }, retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 100, jitter: 0 },
});
for (const type of ['delayed_retry', 'task_timeout', 'scheduled_check', 'scheduled_wakeup'] as const) test(`Timer ${type} fires exactly one durable event`, t => {
  const f = eventFixture(t), timer = make(f, type); drain(f.engine); drain(f.engine);
  const stored = f.engine.status().timers[0]; assert.equal(stored?.status, 'SUCCEEDED'); assert.ok(stored?.firedEventId);
  assert.equal(f.core.events().filter(e => e.payload.kind === 'timer' && e.payload.timerId === timer.id).length, 1);
});
test('Timer dedupe key detects conflicting creation', t => {
  const f = eventFixture(t), timer = make(f); assert.equal(f.engine.createTimer(timer.spec).id, timer.id);
  assert.throws(() => f.engine.createTimer({ ...timer.spec, payload: { changed: true } }), /different/);
});
test('Timer cancellation invalidates a claimed token and never fires', t => {
  const f = eventFixture(t), timer = make(f), claim = f.engine.claim('timer', 'A'); assert.ok(claim);
  const cancelled = f.engine.changeTimer(timer.id, timer.revision, null); assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(f.engine.fireTimer(timer.id, 'A', claim.leaseToken), false); drain(f.engine);
  assert.equal(f.core.events().filter(e => e.payload.kind === 'timer').length, 0);
});
test('Timer reschedule and exact time boundary use injected Clock', t => {
  const f = eventFixture(t), timer = make(f);
  const dueAt = new Date(Date.parse(f.clock.now()) + 1000).toISOString();
  const moved = f.engine.changeTimer(timer.id, 1, dueAt); assert.equal(moved.revision, 2);
  assert.throws(() => f.engine.changeTimer(timer.id, 1, dueAt), /revision/);
  f.clock.advance(999); assert.equal(f.engine.claim('timer', 'A'), undefined);
  f.clock.advance(1); const claim = f.engine.claim('timer', 'A'); assert.ok(claim); assert.equal(f.engine.fireTimer(timer.id, 'A', claim.leaseToken), true);
});
test('Timer marker, event and attempt roll back together on failed event write', t => {
  const f = eventFixture(t), timer = make(f);
  f.db.exec("CREATE TEMP TRIGGER timer_event_fail BEFORE INSERT ON events WHEN NEW.event_type='timer.scheduled_check' BEGIN SELECT RAISE(ABORT,'timer write failed'); END");
  const claim = f.engine.claim('timer', 'A'); assert.ok(claim); assert.equal(f.engine.fireTimer(timer.id, 'A', claim.leaseToken), false);
  assert.equal(f.engine.status().timers[0]?.status, 'RETRY'); assert.equal(f.engine.status().timers[0]?.firedEventId, null);
  assert.equal(f.core.events().filter(e => e.payload.kind === 'timer').length, 0);
  f.db.exec('DROP TRIGGER timer_event_fail'); f.clock.advance(100); drain(f.engine);
  assert.equal(f.engine.status().timers[0]?.status, 'SUCCEEDED'); assert.equal(f.engine.attempts('timer', timer.id).length, 2);
});
test('Timer failure is finite, dead letter is explicit and replay is audited', t => {
  const f = eventFixture(t), timer = make(f);
  f.db.exec("CREATE TEMP TRIGGER timer_fail BEFORE INSERT ON events WHEN NEW.event_type='timer.scheduled_check' BEGIN SELECT RAISE(ABORT,'persistently broken'); END");
  drain(f.engine); f.clock.advance(100); drain(f.engine); f.clock.advance(100); drain(f.engine);
  assert.equal(f.engine.status().timers[0]?.status, 'DEAD_LETTER'); assert.equal(f.engine.attempts('timer', timer.id).length, 2);
  f.db.exec('DROP TRIGGER timer_fail'); f.engine.replay('timer', timer.id, 'operator', 'storage fixed'); drain(f.engine);
  assert.equal(f.engine.status().timers[0]?.status, 'SUCCEEDED'); assert.equal(f.engine.attempts('timer', timer.id).length, 3);
});
test('Timer recovers after reopen with expired lease and rejects its stale Worker', t => {
  const f = eventFixture(t), timer = make(f), a = f.engine.claim('timer', 'A', 10); assert.ok(a);
  f.clock.advance(10); const db = openDatabase(f.path); t.after(() => db.close());
  const recovered = new EventEngine(new SqliteEventStore(db), f.registry, f.clock);
  recovered.recover(); f.clock.advance(100); const b = recovered.claim('timer', 'B'); assert.ok(b);
  assert.equal(recovered.fireTimer(timer.id, 'B', b.leaseToken), true); assert.equal(f.engine.fireTimer(timer.id, 'A', a.leaseToken), false);
  assert.equal(f.core.events().filter(e => e.payload.kind === 'timer').length, 1);
});
