import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';
import { validateCriterionCoverage } from '../../src/application/delivery/criterion-coverage.js';
import { observeApprovedSnapshot } from '../../src/application/delivery/snapshot-verification.js';
import type { FakeIntegrationProof } from '../../src/application/delivery/formal-fake.js';

const dag = [
  { key: 'files' },
  { key: 'files2', deps: ['files'] },
  { key: 'files3', deps: ['files'] },
  { key: 'files4', deps: ['files2', 'files3'] },
  { key: 'files5', deps: ['files4'] },
];

test('B-T5/T4: an independent Ready Task continues after a failure while downstream stays blocked and old events cannot release a new plan', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dag, checksByKey: { files2: ['unsupported-check'] } });
  f.start();
  const byKey = () => Object.fromEntries(f.core.tasks(f.version.id).map(task => [task.spec.key, task]));
  await f.waitIdle(() => { const tasks = byKey(); return tasks.files?.status === 'COMPLETED' && tasks.files3?.status === 'COMPLETED' && tasks.files2?.status === 'BLOCKED'; }, 90000);
  const tasks = byKey();
  assert.equal(tasks.files2?.status, 'BLOCKED', 'failed Task is stopped with a bounded failure');
  assert.equal(tasks.files3?.status, 'COMPLETED', 'independent Ready Task continued');
  assert.equal(tasks.files4?.status, 'PENDING'); assert.equal(tasks.files5?.status, 'PENDING');
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === tasks.files4!.id || attempt.taskId === tasks.files5!.id).length), 0);
  assert.match(tasks.files2!.reason ?? '', /Continuation step failed|Unsupported/);
  // B-T4: a new approved plan version is isolated from the old completion event.
  const oldCompletion = f.kernel.store.atomic(tx => tx.repositories.events.list().find(event => event.eventType === 'task.completed' && event.aggregateId === tasks.files!.id))!;
  const next = f.core.createVersion(f.plan.id, f.version.id, f.version.snapshot, 'autonomy-v3');
  f.core.approveVersion(next.id, next.rowVersion, next.contentHash, 'owner', 'autonomy-v3-approval');
  f.core.activateVersion(next.id, f.version.id, 'autonomy-v3-activate');
  assert.deepEqual(f.core.refreshFromEvent(oldCompletion, 'stale-v2-event'), [], 'old v2 event released nothing in v3');
  const v3 = f.core.tasks(next.id);
  assert.ok(v3.every(task => task.status === 'PENDING'), JSON.stringify(v3.map(task => [task.spec.key, task.status])));
  assert.ok(f.kernel.store.atomic(tx => tx.repositories.events.list().filter(event => event.planVersionId === next.id && ['task.ready', 'task.dispatching'].includes(event.eventType)).length) === 0);
  f.stop();
});

test('Batch C: one start completes the five Task DAG and reaches formal layered project acceptance', { timeout: 240000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dag, formal: true, reviewRequestChangesPerTask: true });
  const tasks = f.core.tasks(f.version.id);
  assert.equal(tasks.length, 5);
  assert.equal(f.status().readyTaskIds.length, 1, 'only Task A is initially Ready');
  f.start();
  await f.waitIdle(() => f.status().completedTaskIds.length === 5, 200000);
  const done = f.core.tasks(f.version.id);
  assert.ok(done.every(task => task.status === 'COMPLETED' && task.acceptanceId), JSON.stringify(done.map(task => [task.spec.key, task.status])));
  // Durable event ordering proves dependency-driven release, not a manual second dispatch.
  const events = f.kernel.store.atomic(tx => tx.repositories.events.list());
  const indexOf = (type: string, aggregateId: string) => events.findIndex(event => event.eventType === type && event.aggregateId === aggregateId);
  const order = done.map(task => ({ task, completed: indexOf('task.completed', task.id), attempt: indexOf('attempt.created', task.id) }));
  for (const item of order) assert.ok(item.attempt >= 0 && item.completed > item.attempt);
  const b = order.find(item => item.task.spec.key === 'files2')!, c = order.find(item => item.task.spec.key === 'files3')!, d = order.find(item => item.task.spec.key === 'files4')!, e = order.find(item => item.task.spec.key === 'files5')!;
  assert.ok(b.attempt > order[0]!.completed && c.attempt > order[0]!.completed, 'B and C follow A');
  assert.ok(d.attempt > b.completed && d.attempt > c.completed, 'D follows both B and C');
  assert.ok(e.attempt > d.completed, 'E follows D');
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations'));
  assert.equal(operations.filter(operation => operation.operationType === 'AGENT_DISPATCH').length, 10);
  assert.equal(operations.filter(operation => operation.operationType === 'MODEL_INVOCATION').length, 25);
  assert.ok(operations.every(operation => operation.status === 'SUCCEEDED'));
  assert.ok(f.budget.ledger().length > 0);
  const fences = f.db.prepare('SELECT state,generation FROM workspace_fences').all() as { state: string; generation: number }[];
  assert.equal(fences.length, 1); assert.equal(fences[0]!.state, 'RELEASED'); assert.equal(fences[0]!.generation, 10);
  assert.equal(f.status().promptsIssued >= 24, true);
  const bindings = { artifacts: [] as { taskKey: string; snapshotPath: string; evidenceId: string }[], checks: [] as { taskKey: string; checkId: string; evidenceId: string }[] };
  for (const task of done) {
    const acceptance = f.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!));
    bindings.artifacts.push({ taskKey: task.spec.key, snapshotPath: task.spec.key + '.json', evidenceId: acceptance.artifactEvidenceIds[0]! });
    bindings.checks.push({ taskKey: task.spec.key, checkId: 'artifact-test', evidenceId: acceptance.checks[0]!.evidenceId });
  }
  const coverage = validateCriterionCoverage(f.kernel, f.evidence, f.version.id, f.contract, f.coverage, bindings);
  assert.equal(coverage.valid, true, JSON.stringify(coverage.gaps));
  assert.equal(observeApprovedSnapshot(f.kernel, f.evidence, f.version.id, f.contract, f.coverage, bindings, f.root).status, 'OBSERVED');
  const acceptance = f.host.fakeAcceptance!;
  const base = { planVersionId: f.version.id, contract: f.contract, coverage: f.coverage, bindings, policy: f.policy, root: f.root };
  const proof = acceptance.issue({ planVersionId: f.version.id, contract: f.contract, coverage: f.coverage, bindings, policy: f.policy }) as FakeIntegrationProof;
  assert.equal(proof.manifest.length, 5);
  const input = { ...base, proofKey: proof.id };
  assert.equal(acceptance.integration(input, 'auto/integration').status, 'ACCEPTED');
  for (const milestone of ['MODEL', 'FEATURE', 'DELIVERY']) assert.equal(acceptance.milestone(input, milestone, 'auto/integration', `auto/milestone-${milestone}`).status, 'ACCEPTED');
  assert.equal(acceptance.project(input, 'auto/integration', ['auto/milestone-MODEL', 'auto/milestone-FEATURE', 'auto/milestone-DELIVERY'], 'auto/project').status, 'READY_FOR_HUMAN_ACCEPTANCE');
  acceptance.release(proof.id);
  f.stop();
});
