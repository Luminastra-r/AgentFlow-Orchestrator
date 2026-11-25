import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

const independent = [{ key: 'files' }, { key: 'files2' }];

test('A1: repair exhaustion escalates to a durable Human Action Request while an independent Task still completes', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: independent, parallel: { maxConcurrentTasks: 2, peerDelayMs: 150 }, repair: { maxRepairsPerTask: 1 }, reviewModeByTask: { files: 'always_changes', files2: 'changes_once' } });
  const a = f.core.tasks(f.version.id).find(task => task.spec.key === 'files')!;
  f.start();
  await f.waitIdle(() => {
    const current = f.core.tasks(f.version.id);
    return current.find(task => task.id === a.id)!.status === 'BLOCKED' && current.find(task => task.spec.key === 'files2')!.status === 'COMPLETED' && f.status().humanActionsOpen >= 1;
  }, 150000);
  const tasks = f.core.tasks(f.version.id), blocked = tasks.find(task => task.id === a.id)!, sibling = tasks.find(task => task.spec.key === 'files2')!;
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.acceptanceId, null, 'PM never marks a blocked Task complete');
  assert.equal(sibling.status, 'COMPLETED');
  assert.ok(sibling.acceptanceId);
  const repairs = f.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'AUTONOMY_REPAIR'));
  assert.equal(repairs.filter(record => record.taskId === a.id).length, 1, 'the blocked Task used its single approved repair');
  assert.equal(repairs.filter(record => record.taskId === sibling.id).length, 1, 'the accepted sibling stayed inside its own budget');
  assert.equal(f.continuation.driver.repairs.limits(a.id, f.project.id).task, 1);
  const decisions = f.continuation.coordination.decisions(f.project.id);
  assert.ok(decisions.some(decision => decision.decisionType === 'WAIT_FOR_HUMAN' && decision.affectedTaskIds.includes(a.id)), JSON.stringify(decisions.map(decision => decision.decisionType)));
  assert.ok(decisions.some(decision => decision.decisionType === 'REQUEST_BOUNDED_REPAIR' && decision.affectedTaskIds.includes(a.id)), 'the bounded repair was audited before it ran');
  assert.ok(decisions.some(decision => ['CONTINUE_INDEPENDENT_TASKS', 'REQUEST_PLANNER_DIAGNOSIS'].includes(decision.decisionType)), 'PM recorded the follow-up scope decision');
  const request = f.continuation.coordination.humanActionViews().find(view => view.request.taskId === a.id)!;
  assert.equal(request.status, 'OPEN');
  assert.equal(request.request.requiredDecision, 'AUTHORIZE_REPAIR_OR_REPLAN');
  assert.ok(request.request.evidenceReferences.length > 0, 'the escalation references the gate Evidence');
  assert.equal(f.continuation.driver.repairs.limits(a.id, f.project.id).task, 1, 'PM cannot raise its own repair allowance');
  const dispatches = f.agents.store.atomic(tx => tx.agentList('agent_dispatches')).filter(dispatch => dispatch.binding.taskId === a.id);
  assert.equal(dispatches.length, 2, 'one build plus exactly one approved repair');
  const repairsBefore = f.status().repairsIssued, decisionsBefore = decisions.length, requestsBefore = f.continuation.coordination.humanActionViews().length;
  // Duplicate delivery of the same blocked fact cannot add a second decision or escalation.
  const blockedEvent = f.kernel.store.atomic(tx => tx.repositories.events.list().find(event => event.eventType === 'task.blocked' && event.aggregateId === a.id))!;
  assert.deepEqual(f.core.refreshFromEvent(blockedEvent, 'b3-duplicate-block'), []);
  await f.continuation.settle();
  while (f.engine.tick('b3-duplicate') > 0) { }
  f.continuation.coordination.materialize();
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(f.status().repairsIssued, repairsBefore);
  assert.equal(f.continuation.coordination.decisions(f.project.id).length, decisionsBefore);
  assert.equal(f.continuation.coordination.humanActionViews().length, requestsBefore);
  assert.equal(f.continuation.driver.repairs.limits(a.id, f.project.id).task, 1);
  f.stop();
});

test('A2: the per-run repair budget stops a second Task from consuming another repair', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: independent, parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 }, repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 1 }, reviewModeByTask: { files: 'always_changes', files2: 'always_changes' } });
  f.start();
  await f.waitIdle(() => f.core.tasks(f.version.id).every(task => task.status === 'BLOCKED') && f.status().humanActionsOpen === 2, 150000);
  assert.equal(f.status().repairsIssued, 1, 'only one repair was allowed for the whole run');
  const tasks = f.core.tasks(f.version.id);
  assert.ok(tasks.every(task => task.status === 'BLOCKED' && task.acceptanceId === null));
  const second = tasks.find(task => task.spec.key === 'files2')!;
  assert.match(second.reason ?? '', /RUN_REPAIR_LIMIT|TASK_REPAIR_LIMIT/);
  const dispatches = f.agents.store.atomic(tx => tx.agentList('agent_dispatches')).filter(dispatch => dispatch.binding.taskId === second.id);
  assert.equal(dispatches.length, 1, 'the exhausted Task never calls the Builder again');
  const requests = f.continuation.coordination.humanActionViews().filter(view => view.status === 'OPEN');
  assert.equal(requests.length, 2);
  assert.ok(requests.some(view => view.request.requiredDecision === 'AUTHORIZE_RUN_REPAIR_OR_REPLAN' || view.request.requiredDecision === 'AUTHORIZE_REPAIR_OR_REPLAN'));
  f.stop();
});

test('A3: an authorized repair cannot bypass the configured Attempt limit and no budget is raised', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }], parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 }, repair: { maxRepairsPerTask: 0, maxAttemptsPerTask: 1 }, reviewModeByTask: { files: 'changes_once' } });
  f.start();
  await f.waitIdle(() => f.core.tasks(f.version.id)[0]!.status === 'BLOCKED' && f.status().humanActionsOpen === 1, 120000);
  const task = f.core.tasks(f.version.id)[0]!, request = f.continuation.coordination.humanActionViews().find(view => view.status === 'OPEN')!;
  assert.equal(f.status().repairsIssued, 0);
  const hardLimits = ['pm', 'planner', 'builder', 'reviewer'].map(role => f.budget.balance(f.budgets[role as 'pm'].id).hardLimit);
  const resumed = f.continuation.coordination.resolveHumanAction(request.request.requestId, { decision: 'AUTHORIZE_REPAIR', actor: 'owner', additionalRepairs: 1, note: 'One more bounded attempt' }, 'b3-a3-authorize');
  assert.equal(resumed.resumedTaskId, task.id);
  assert.equal(f.continuation.driver.repairs.limits(task.id, f.project.id).task, 1, 'only the explicit human authorization adds one repair');
  await f.waitIdle(() => f.core.tasks(f.version.id)[0]!.status === 'BLOCKED', 60000);
  const after = f.core.tasks(f.version.id)[0]!;
  assert.match(after.reason ?? '', /AUTONOMY_ATTEMPT_LIMIT/);
  assert.equal(f.status().repairsIssued, 0, 'the Attempt limit was reached before any repair could be charged');
  assert.deepEqual(['pm', 'planner', 'builder', 'reviewer'].map(role => f.budget.balance(f.budgets[role as 'pm'].id).hardLimit), hardLimits);
  assert.equal(f.continuation.coordination.humanActionViews().find(view => view.request.requestId === request.request.requestId)!.status, 'RESOLVED');
  f.stop();
});
