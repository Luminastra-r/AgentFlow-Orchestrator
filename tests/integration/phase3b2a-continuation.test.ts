import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';
import { HostLeaseService } from '../../src/application/autonomy/host-lease.js';

type Fixture = Awaited<ReturnType<typeof autonomyFixture>>;
const completed = (f: Fixture) => f.status().completedTaskIds.length;

test('B-T2/T1/T7: durable Ready Task starts A to B once and duplicate events or results add nothing', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }, { key: 'files2', deps: ['files'] }], reviewRequestChangesPerTask: true });
  // B-T2: Ready state and no execution exist before the single start trigger.
  assert.equal(f.status().readyTaskIds.length, 1);
  assert.equal(f.agents.store.atomic(tx => tx.agentList('agent_dispatches').length), 0);
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').length), 0);
  f.start();
  // Wait for a real terminal condition. A Task that is permanently blocked is a
  // failed execution, not something to hide behind the test timeout.
  await f.waitIdle(() => completed(f) === 2 || f.core.tasks(f.version.id).some(task => ['BLOCKED', 'FAILED', 'CANCELLED'].includes(task.status)), 90000);
  const tasks = f.core.tasks(f.version.id);
  assert.ok(tasks.every(task => task.status === 'COMPLETED'), `${JSON.stringify(tasks.map(task => [task.spec.key, task.status, task.reason]))} lastError=${f.status().lastError}`);
  assert.ok(tasks.every(task => task.acceptanceId));
  const events = f.kernel.store.atomic(tx => tx.repositories.events.list());
  const aCompleted = events.findIndex(event => event.eventType === 'task.completed' && event.aggregateId === tasks[0]!.id);
  const bAttempt = events.findIndex(event => event.eventType === 'attempt.created' && event.aggregateId === tasks[1]!.id);
  assert.ok(aCompleted >= 0 && bAttempt > aCompleted, 'Task B attempt follows the durable Task A completion event');
  const dispatches = f.agents.store.atomic(tx => tx.agentList('agent_dispatches'));
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations'));
  assert.ok(dispatches.length >= 4 && dispatches.every(dispatch => dispatch.transportStatus === 'SETTLED'));
  assert.ok(operations.filter(operation => operation.operationType === 'AGENT_DISPATCH').every(operation => operation.status === 'SUCCEEDED'));
  assert.equal(f.status().promptsIssued > 0, true, 'the driver issued every prompt');
  // B-T8: one workspace, one worker slot. Each dispatch increments the fence generation.
  const fences = f.db.prepare('SELECT state,generation FROM workspace_fences').all() as { state: string; generation: number }[];
  assert.equal(fences.length, 1); assert.equal(fences[0]!.state, 'RELEASED'); assert.equal(fences[0]!.generation, dispatches.length);
  // B-T1: replaying the completed event with fresh keys never releases another Task.
  const completion = events.find(event => event.eventType === 'task.completed' && event.aggregateId === tasks[0]!.id)!;
  assert.deepEqual(f.core.refreshFromEvent(completion, 'duplicate-1'), []);
  assert.deepEqual(f.core.refreshFromEvent(completion, 'duplicate-2'), []);
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').length), 2);
  assert.equal(f.agents.store.atomic(tx => tx.agentList('agent_dispatches').length), dispatches.length);
  // B-T7: repeated result processing cannot add Evidence, cost or a new acceptance.
  const evidenceBefore = f.kernel.store.atomic(tx => tx.list('evidence_records').length);
  const gatesBefore = f.kernel.store.atomic(tx => tx.list('execution_gate_results').length);
  const ledgerBefore = f.budget.ledger().length;
  f.agents.pump(false); while (f.engine.tick('reliability') > 0) { }
  await f.continuation.settle();
  assert.equal(f.kernel.store.atomic(tx => tx.list('evidence_records').length), evidenceBefore);
  assert.equal(f.kernel.store.atomic(tx => tx.list('execution_gate_results').length), gatesBefore);
  assert.equal(f.budget.ledger().length, ledgerBefore);
  assert.equal(completed(f), 2);
  f.stop();
});

test('B-T3: a lost external dispatch is kept UNKNOWN and never resent', { timeout: 60000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }], mode: 'response-lost' });
  f.start();
  await f.waitIdle(() => (f.status().lastError ?? '').includes('UNKNOWN'), 30000);
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.operationType === 'AGENT_DISPATCH'));
  assert.equal(operations.length, 1);
  assert.equal(operations[0]!.status, 'UNKNOWN');
  assert.equal(operations[0]!.dispatchCount, 1);
  const dispatches = f.agents.store.atomic(tx => tx.agentList('agent_dispatches').length);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.operationType === 'AGENT_DISPATCH').length), 1, 'no blind resend');
  assert.equal(f.agents.store.atomic(tx => tx.agentList('agent_dispatches').length), dispatches);
  assert.equal(f.status().completedTaskIds.length, 0);
  f.stop();
});

test('B-T6: a paused project starts no new Task or operation', { timeout: 60000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }, { key: 'files2', deps: ['files'] }] });
  f.core.pauseForRuntimeSecurity(f.project.id, 'pause-before-run');
  assert.ok(f.core.tasks(f.version.id).every(task => task.status === 'PAUSED'));
  f.start();
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').length), 0);
  assert.equal(f.agents.store.atomic(tx => tx.agentList('agent_dispatches').length), 0);
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').length), 0);
  f.stop();
});

test('5B-B5: a second host cannot acquire the project lease while the first is running', { timeout: 30000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }] });
  f.start();
  const owner = f.host.hostLease?.status();
  assert.equal(owner?.held, true);
  const second = new HostLeaseService(f.db, { projectId: f.project.id, hostInstanceId: 'host-b-phase5b', ttlMs: 60000, heartbeatMs: 1000 });
  const result = second.acquire();
  assert.equal(result.acquired, false);
  if (!result.acquired) assert.equal(result.code, 'HOST_LEASE_HELD');
  assert.equal(second.isHeld(), false);
  f.stop();
});

test('5B-C1: a local fixture Reviewer cannot satisfy PRODUCTION review trust', { timeout: 90000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files' }], reviewModeByTask: { files: 'pass' }, reviewTrustMode: 'PRODUCTION',
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 1, maxAttemptsPerTask: 1 },
  });
  f.start();
  await f.waitIdle(() => f.core.tasks(f.version.id).some(task => ['BLOCKED', 'FAILED', 'CANCELLED'].includes(task.status)) || f.status().completedTaskIds.length === 1, 60000);
  const tasks = f.core.tasks(f.version.id);
  assert.equal(tasks.some(task => task.status === 'COMPLETED' && task.acceptanceId), false, 'a fixture Reviewer must not produce an accepted Task in PRODUCTION mode');
  const gates = f.kernel.store.atomic(tx => tx.list('execution_gate_results'));
  assert.ok(gates.some(gate => gate.reasons.some(reason => reason.includes('production-independent'))), `gate reasons: ${JSON.stringify(gates.map(gate => gate.reasons))}`);
  f.stop();
});
