import test from 'node:test';
import assert from 'node:assert/strict';
import { activeFixture, complete, fixture, snapshot, hash } from '../fixtures/helpers.js';
import { Core, openDatabase, SqliteUnitOfWork, runtime, type Task, type UnitOfWork, type Repositories } from '../../src/index.js';

test('diamond readiness requires A, then both B and C; no automatic scheduler runs', t => {
  const { core, plan, version } = activeFixture(t);
  assert.equal(core.executable(plan.id).length, 0);
  assert.deepEqual(core.refreshReadiness(version.id, 'refresh1').map(t => t.spec.key), ['A']);
  const lookup = (key: string): Task => { const task = core.tasks(version.id).find(t => t.spec.key === key); assert.ok(task); return task; };
  assert.deepEqual([...core.predecessors(lookup('D').id)].sort(), ['B', 'C']);
  complete(core, lookup('A'));
  assert.equal(lookup('B').status, 'PENDING');
  assert.deepEqual(core.refreshReadiness(version.id, 'refresh2').map(t => t.spec.key), ['B', 'C']);
  complete(core, lookup('B'));
  assert.deepEqual(core.refreshReadiness(version.id, 'refresh3'), []);
  assert.throws(() => core.transition(lookup('D').id, 1, 'READY', 'bypass', {}, 'bypass'), /Predecessors/);
  complete(core, lookup('C'));
  assert.deepEqual(core.refreshReadiness(version.id, 'refresh4').map(t => t.spec.key), ['D']);
  complete(core, lookup('D'));
  assert.equal(core.tasks(version.id).filter(t => t.status === 'COMPLETED').length, 4);
  const milestone = core.milestones(version.id)[0]; assert.ok(milestone);
  assert.equal(milestone.status, 'PENDING'); // Task acceptance is not milestone acceptance.
  const digest = runtime.hash(core.tasks(version.id).sort((a, b) => a.spec.key.localeCompare(b.spec.key)).map(t => ({ taskId: t.id, snapshotDigest: t.submission?.snapshotDigest ?? null })));
  assert.throws(() => core.acceptMilestone(milestone.id, hash, runtime.id(), 'wrong-review'), /match/);
  assert.equal(core.acceptMilestone(milestone.id, digest, runtime.id(), 'review').status, 'ACCEPTED');
});

test('state/history/event are atomic at every write failure point', t => {
  const { core, db, version } = activeFixture(t, ['A']);
  const task = core.tasks(version.id)[0]; assert.ok(task);
  const count = core.events().length;
  for (const [table, predicate, action] of [
    ['events', "NEW.event_type='task.ready'", 'INSERT'],
    ['task_state_transitions', '1=1', 'INSERT'],
    ['tasks', "NEW.status='READY'", 'UPDATE'],
  ]) {
    db.exec(`CREATE TEMP TRIGGER fail_write BEFORE ${action} ON ${table} WHEN ${predicate} BEGIN SELECT RAISE(ABORT,'injected failure'); END;`);
    assert.throws(() => core.transition(task.id, task.rowVersion, 'READY', 'ready', {}, 'retry-same-key'), /injected/);
    db.exec('DROP TRIGGER fail_write');
    assert.equal(core.getTask(task.id).status, 'PENDING'); assert.equal(core.getTask(task.id).rowVersion, 1);
    assert.equal(core.taskHistory(task.id).length, 0); assert.equal(core.events().length, count);
    assert.equal(db.prepare('SELECT count(*) n FROM command_receipts WHERE key=?').get('retry-same-key')?.n, 0);
  }
  const changed = core.transition(task.id, 1, 'READY', 'ready', {}, 'retry-same-key');
  const again = core.transition(task.id, 1, 'READY', 'ready', {}, 'retry-same-key');
  assert.deepEqual(again, changed); assert.equal(core.taskHistory(task.id).length, 1);
  assert.equal(core.events(task.id).filter(e => e.eventType === 'task.ready').length, 1);
});

test('idempotent requests replay after reopen; conflicting key and stale row are rejected', t => {
  const { core, path, version } = activeFixture(t, ['A']);
  const task = core.tasks(version.id)[0]; assert.ok(task);
  const first = core.transition(task.id, 1, 'READY', 'external event e1', {}, 'source/e1');
  const secondDb = openDatabase(path); t.after(() => secondDb.close());
  const second = new Core(new SqliteUnitOfWork(secondDb), runtime);
  assert.deepEqual(second.transition(task.id, 1, 'READY', 'external event e1', {}, 'source/e1'), first);
  assert.throws(() => second.transition(task.id, 1, 'PAUSED', 'external event e1', {}, 'source/e1'), /different/);
  assert.throws(() => second.transition(task.id, 1, 'PAUSED', 'stale', {}, 'new-request'), /changed/);
  assert.equal(second.events(task.id).filter(e => e.eventType === 'task.ready').length, 1);
});

test('draft dependency add/remove is transactional and approved graph is immutable', t => {
  const { core } = fixture(t);
  const p = core.createProject({ name: 'Project', repositoryPath: 'D:\\test' }, 'p');
  const plan = core.createPlan(p.id, 'Plan', 'plan');
  let v = core.createVersion(plan.id, null, snapshot(['A', 'B']), 'v');
  const edge = { predecessor: 'A', successor: 'B', kind: 'task_completed' as const };
  v = core.changeDependency(v.id, v.rowVersion, edge, 'add', 'add');
  const changedHash = v.contentHash;
  assert.equal(v.snapshot.dependencies.length, 1);
  assert.throws(() => core.changeDependency(v.id, v.rowVersion, edge, 'add', 'duplicate'), /invalid/);
  assert.throws(() => core.changeDependency(v.id, v.rowVersion, { ...edge, predecessor: 'B', successor: 'A' }, 'add', 'cycle'), /acyclic/);
  assert.equal(core.getVersion(v.id).contentHash, changedHash);
  v = core.changeDependency(v.id, v.rowVersion, edge, 'remove', 'remove');
  assert.equal(v.snapshot.dependencies.length, 0);
  v = core.approveVersion(v.id, v.rowVersion, v.contentHash, 'owner', 'approve');
  assert.throws(() => core.changeDependency(v.id, v.rowVersion, edge, 'add', 'frozen'), /draft/);
});

test('v1 to v2 to v3 preserves immutable history and materialized task associations', t => {
  const { core, plan, version } = activeFixture(t, ['A']);
  const original = core.getVersion(version.id);
  core.refreshReadiness(version.id, 'ready');
  const v2 = core.createVersion(plan.id, version.id, snapshot(['A', 'B']), 'v2');
  core.approveVersion(v2.id, v2.rowVersion, v2.contentHash, 'owner', 'approve2');
  core.activateVersion(v2.id, version.id, 'activate2');
  assert.equal(core.currentVersion(plan.id)?.id, v2.id);
  assert.equal(core.tasks(version.id)[0]?.status, 'CANCELLED');
  assert.deepEqual(core.getVersion(version.id), original);
  const v3 = core.createVersion(plan.id, v2.id, snapshot(['B']), 'v3');
  core.approveVersion(v3.id, v3.rowVersion, v3.contentHash, 'owner', 'approve3');
  core.activateVersion(v3.id, v2.id, 'activate3');
  assert.deepEqual(core.history(plan.id).map(v => v.version), [1, 2, 3]);
  assert.equal(core.currentVersion(plan.id)?.version, 3);
  assert.throws(() => core.activateVersion(v2.id, v3.id, 'regress'), /advance/);
  assert.deepEqual(core.diff(version.id, v2.id).added, ['B']);
  assert.equal(core.getRun(plan.runId).epoch, 3);
});

test('failed activation leaves pointer, old task states, epoch, events and receipt unchanged', t => {
  const { core, db, plan, version } = activeFixture(t, ['A']);
  core.refreshReadiness(version.id, 'ready');
  const v2 = core.createVersion(plan.id, version.id, snapshot(['B']), 'v2');
  core.approveVersion(v2.id, v2.rowVersion, v2.contentHash, 'owner', 'approve2');
  const before = { events: core.events(), task: core.tasks(version.id), run: core.getRun(plan.runId), plan: core.getPlan(plan.id) };
  db.exec("CREATE TEMP TRIGGER fail_activation BEFORE INSERT ON events WHEN NEW.event_type='plan.changed' BEGIN SELECT RAISE(ABORT,'activation interrupted'); END");
  assert.throws(() => core.activateVersion(v2.id, version.id, 'activation-retry'), /interrupted/);
  db.exec('DROP TRIGGER fail_activation');
  assert.deepEqual({ events: core.events(), task: core.tasks(version.id), run: core.getRun(plan.runId), plan: core.getPlan(plan.id) }, before);
  assert.equal(core.activateVersion(v2.id, version.id, 'activation-retry').activeVersionId, v2.id);
});

test('active execution prevents plan switching and completion requires evidence', t => {
  const { core, plan, version } = activeFixture(t, ['A']);
  const ready = core.refreshReadiness(version.id, 'ready')[0]; assert.ok(ready);
  const execution = { attemptId: runtime.id(), epoch: 1, leaseExpiresAt: new Date(Date.now() + 60000).toISOString(), reservationId: runtime.id(), resourceLockId: runtime.id() };
  let task = core.transition(ready.id, ready.rowVersion, 'DISPATCHING', 'dispatch', { execution }, 'dispatch');
  const v2 = core.createVersion(plan.id, version.id, snapshot(['B']), 'v2');
  core.approveVersion(v2.id, v2.rowVersion, v2.contentHash, 'owner', 'approve2');
  assert.throws(() => core.activateVersion(v2.id, version.id, 'switch'), /settled/);
  task = core.transition(task.id, task.rowVersion, 'RUNNING', 'ack', { acceptedAttemptId: execution.attemptId }, 'ack');
  task = core.transition(task.id, task.rowVersion, 'REVIEW', 'Agent says done', { completionClaim: true }, 'claim');
  assert.throws(() => core.transition(task.id, task.rowVersion, 'COMPLETED', 'claim only', {}, 'false-done'), /required/);
  task = core.recordSubmission(task.id, task.rowVersion, { snapshotDigest: hash, artifactEvidenceIds: [runtime.id()] }, 'artifact');
  assert.ok(task.submission); assert.equal(task.acceptanceId, null);
});

test('transaction-scoped repositories cannot escape and async transactions are rejected', t => {
  const { uow } = fixture(t);
  const escaped = uow.transaction(r => r.projects);
  assert.throws(() => escaped.list(), /escaped/);
  assert.throws(() => uow.transaction(() => Promise.resolve(1)), /synchronous/);
});

test('application operates only through its UnitOfWork port', t => {
  const { uow } = fixture(t); let count = 0;
  const port: UnitOfWork = { transaction<T>(body: (r: Repositories) => T): T { count++; return uow.transaction(body); } };
  const core = new Core(port, runtime);
  const p = core.createProject({ name: 'Via port', repositoryPath: 'D:\\port' }, 'port');
  assert.equal(core.getProject(p.id).name, 'Via port'); assert.equal(count, 2);
});
