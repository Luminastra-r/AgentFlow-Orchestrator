import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

const dag = [
  { key: 'files' },
  { key: 'files2', deps: ['files'] },
  { key: 'files3', deps: ['files'] },
  { key: 'files4', deps: ['files2', 'files3'] },
  { key: 'files5', deps: ['files4'] },
];

test('Batch B: B/C are integrated and formally accepted before D is released, then all five Tasks deliver', { timeout: 300000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dag, formal: true, parallel: { maxConcurrentTasks: 2, peerDelayMs: 250, gateTaskKey: 'files4' } });
  assert.equal(f.status().readyTaskIds.length, 1);
  f.start();
  await f.waitIdle(() => {
    const integration = f.status().integration;
    return f.status().completedTaskIds.length === 5 && integration?.formalStatus === 'READY_FOR_HUMAN_ACCEPTANCE';
  }, 250000);
  const tasks = f.core.tasks(f.version.id), byKey = Object.fromEntries(tasks.map(task => [task.spec.key, task]));
  assert.ok(tasks.every(task => task.status === 'COMPLETED' && task.acceptanceId), JSON.stringify(tasks.map(task => [task.spec.key, task.status, task.reason])));

  // D was not dispatched by generic predecessor readiness. The durable integration
  // event precedes D's Ready transition and its first Attempt.
  const events = f.kernel.store.atomic(tx => tx.repositories.events.list());
  const indexOf = (type: string, aggregateId: string) => events.findIndex(event => event.eventType === type && event.aggregateId === aggregateId);
  const integrationIndex = events.findIndex(event => event.eventType === 'delivery.integration_accepted' && event.planVersionId === f.version.id);
  const acceptanceCheck = events.findIndex(event => event.eventType === 'delivery.integration_evaluated' && event.planVersionId === f.version.id);
  const dReady = indexOf('task.ready', byKey.files4!.id), dAttempt = indexOf('attempt.created', byKey.files4!.id), eAttempt = indexOf('attempt.created', byKey.files5!.id);
  assert.ok(acceptanceCheck >= 0 && integrationIndex > acceptanceCheck, 'real integration check precedes the accepted integration event');
  assert.ok(dReady > integrationIndex, 'D became Ready only after the durable integration acceptance');
  assert.ok(dAttempt > dReady && eAttempt > indexOf('task.completed', byKey.files4!.id), 'D and E follow their durable release events');
  for (const key of ['files2', 'files3']) {
    const task = byKey[key]!;
    assert.ok(indexOf('task.completed', task.id) < integrationIndex, `${key} was accepted before integration`);
  }
  const integration = f.status().integration!;
  const gate = integration.gates.find(item => item.gate === 'integration');
  assert.ok(gate && gate.status === 'ACCEPTED', JSON.stringify(integration));
  assert.equal(gate!.current, 'STALE', 'the B/C gate acceptance is historical once D/E advanced the integration baseline');
  assert.ok(integration.mergedTaskKeys.length === 5, JSON.stringify(integration.mergedTaskKeys));
  assert.equal(integration.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  // 4F-B: the normal formal path closes its own verifier hold. No operator
  // release-integration-fence step is required after a trusted completion.
  const verifierFences = f.db.prepare("SELECT state FROM workspace_fences WHERE owner LIKE 'fake-acceptance/%'").all() as { state: string }[];
  assert.equal(verifierFences.length, 1, JSON.stringify(verifierFences));
  assert.equal(verifierFences[0]!.state, 'RELEASED');
  assert.equal(f.continuation.integration?.formalEffectiveness(), 'CURRENT');

  // The same integrated source contains every accepted artifact and its real identities.
  const artifacts = ['files.json', 'files2.json', 'files3.json', 'files4.json', 'files5.json'];
  for (const artifact of artifacts) assert.ok(existsSync(join(f.integrationRoot!, artifact)), `${artifact} is present in the integrated baseline`);
  assert.equal(JSON.parse(readFileSync(join(f.integrationRoot!, 'files3.json'), 'utf8')).name, 'cli.cjs');
  const worktrees = f.status().worktrees;
  assert.equal(worktrees.length, 5);
  assert.equal(new Set(worktrees.map(tree => tree.path)).size, 5);
  const listed = execFileSync('git', ['-C', f.repositoryRoot!, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }).split(/\r?\n\r?\n/).filter(Boolean);
  assert.equal(listed.length, 7, 'main + five Task Worktrees + one Integration Worktree');

  // Formal layered records are bound to the integration baseline.
  const receipts = f.db.prepare("SELECT key,result FROM command_receipts WHERE key LIKE 'auto/formal/%'").all() as { key: string; result: string }[];
  const project = receipts.find(row => row.key.endsWith('/project'));
  assert.ok(project, JSON.stringify(receipts.map(row => row.key)));
  assert.equal(JSON.parse(project!.result).status, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.ok(receipts.some(row => row.key.includes('/integration')), 'formal integration acceptance was recorded');
  const costReport = f.continuation.costReport({ projectId: f.project.id, planId: f.plan.id });
  assert.equal(costReport.json.delivery?.integration, 'ACCEPTED', 'delivery facts are derived from persisted events, not caller input');
  assert.equal(costReport.json.delivery?.projectStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(costReport.json.delivery?.productionTrust, 'PRODUCTION_TRUST_NOT_READY');
  assert.ok(costReport.json.delivery?.reviewerSources?.every(source => source !== 'REAL_INDEPENDENT_REVIEWER'), 'fixture Reviewer is never reported as real');
  assert.equal(costReport.json.cost.roleActualUnits.UNATTRIBUTED ?? 0, 0, 'no Builder cost may fall into UNATTRIBUTED');
  assert.ok(!costReport.json.cost.models.some(model => model.includes('["')), 'no opaque model array may be reported as a model id');

  // Artifact drift after integration makes the formal acceptance stale.
  const target = join(f.integrationRoot!, 'files5.json');
  writeFileSync(target, readFileSync(target, 'utf8') + ' ');
  assert.equal(f.continuation.integration?.formalEffectiveness(), 'STALE', 'changed integrated artifact cannot remain CURRENT');

  // Cleanup is allowed only after settled writers, committed results and merges.
  for (const tree of worktrees) {
    const cleanup = f.continuation.worktrees!.cleanup(tree.attemptId);
    assert.equal(cleanup.removed, true, `${tree.taskKey}: ${cleanup.reason}`);
  }
  f.stop();
});
