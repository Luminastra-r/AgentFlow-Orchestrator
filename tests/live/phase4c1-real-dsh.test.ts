import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setupPhase4C1, runPhase4C1Host } from '../fixtures/phase4c1-scenario.js';

const enabled = process.env.PHASE4C1_REAL_DSH === '1';

interface Result {
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  sessions: { externalSessionId: string | null; status: string; workspaceAlias: string }[];
  provider: { requestCount: number; maxConcurrency: number; builderIntervals: { taskKey: string; requests: number; start: string | null; end: string | null }[]; gatewayRequests: { role: string; task_key: string }[] };
  toolEvents: { sessionUpdate: string }[];
  permissions: { decision: { outcome: string; tool_name: string | null; path: string | null } }[];
  worktrees: { taskKey: string; attemptId: string; path: string; branch: string; baseCommit: string; commit: string | null }[];
  artifacts: { id: string; taskId: string }[];
  dispatches: { result: string | null; taskId: string }[];
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
}

test('Batch A: two real DSH sessions execute overlapping Builder work in independent Git worktrees', { skip: enabled ? false : 'PHASE4C1_REAL_DSH is not set', timeout: 300000 }, async t => {
  const project = await setupPhase4C1({
    tasks: [{ key: 'files' }, { key: 'files2', deps: ['files'] }, { key: 'files3', deps: ['files'] }],
    formal: false, integration: false, maxConcurrentTasks: 2,
  });
  t.after(() => project.setup.close());
  const run = runPhase4C1Host(project, { name: 'batch-a', maxConcurrentTasks: 2, stopWhen: { completedCount: 3 }, timeoutMs: 240000 });
  const result = run.result as unknown as Result;
  assert.ok(result.tasks.every(task => task.status === 'COMPLETED' && task.accepted), JSON.stringify(result.tasks));
  assert.ok(result.provider.requestCount >= 6, `expected at least six Builder provider requests, got ${result.provider.requestCount}`);
  assert.ok(result.toolEvents.filter(event => event.sessionUpdate === 'tool_call').length >= 3, JSON.stringify(result.toolEvents));
  assert.ok(result.permissions.filter(permission => permission.decision.outcome === 'allow_once' && permission.decision.tool_name === 'write').length >= 3, JSON.stringify(result.permissions));
  assert.ok(result.artifacts.length >= 3, JSON.stringify(result.artifacts));
  const b = result.provider.builderIntervals.find(item => item.taskKey === 'files2')!;
  const c = result.provider.builderIntervals.find(item => item.taskKey === 'files3')!;
  assert.ok(b.start && b.end && c.start && c.end, JSON.stringify(result.provider.builderIntervals));
  assert.ok(Date.parse(b.start!) <= Date.parse(c.end!) && Date.parse(c.start!) <= Date.parse(b.end!), `Builder request intervals did not overlap: ${JSON.stringify({ b, c })}`);
  assert.ok(result.provider.maxConcurrency >= 2, `max concurrency ${result.provider.maxConcurrency}`);
  const current = result.worktrees.filter(item => ['files2', 'files3'].includes(item.taskKey));
  assert.equal(current.length, 2);
  assert.equal(new Set(current.map(item => item.path)).size, 2, 'B/C worktree paths must differ');
  assert.equal(new Set(current.map(item => item.baseCommit)).size, 1, 'B/C base commits must match');
  assert.ok(current.every(item => item.baseCommit === project.setup.baseCommit));
  for (const taskKey of ['files', 'files2', 'files3']) {
    const diff = git(join(project.setup.worktreesRoot, taskKey), ['diff', '--name-only', project.setup.baseCommit, '--']).split('\n').filter(Boolean);
    assert.deepEqual(diff, [`${taskKey}.json`], `${taskKey} changed files outside its approved artifact`);
  }
  assert.ok(result.sessions.filter(session => session.status === 'CLOSED').length >= 3, JSON.stringify(result.sessions));
  assert.ok(result.dispatches.every(dispatch => dispatch.result === 'COMPLETION_CLAIM'), JSON.stringify(result.dispatches));
});

test('Batch B: one start drives a five-Task project through real DSH Builder sessions, Git integration and formal Project technical acceptance', { skip: enabled ? false : 'PHASE4C1_REAL_DSH is not set', timeout: 420000 }, async t => {
  const project = await setupPhase4C1({
    tasks: [{ key: 'files' }, { key: 'files2', deps: ['files'] }, { key: 'files3', deps: ['files'] }, { key: 'files4', deps: ['files2', 'files3'] }, { key: 'files5', deps: ['files4'] }],
    formal: true, integration: true, maxConcurrentTasks: 2,
  });
  t.after(() => project.setup.close());
  const run = runPhase4C1Host(project, { name: 'batch-b', maxConcurrentTasks: 2, stopWhen: { completedCount: 5, formalStatus: 'READY_FOR_HUMAN_ACCEPTANCE' }, timeoutMs: 350000 });
  const result = run.result as unknown as Result & {
    integration: { state: string; formalStatus: string; reasons: string[] } | null;
    humanPrompts: number;
    costReport: { json: { tasks: { accepted: number }; delivery?: { formalStatus: string } } };
    dshUsage: { usage: { status: string; events_with_usage: number } }[];
    runStatus: { lastError: string | null };
  };
  assert.ok(result.tasks.every(task => task.status === 'COMPLETED' && task.accepted), JSON.stringify(result.tasks));
  assert.equal(result.tasks.length, 5);
  assert.equal(result.humanPrompts, 0, 'no human per-Task prompt was issued');
  assert.equal(result.integration?.state, 'ACCEPTED', JSON.stringify(result.integration));
  assert.equal(result.integration?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE', JSON.stringify(result.integration));
  assert.equal(result.costReport.json.tasks.accepted, 5);
  assert.ok(result.provider.requestCount >= 10, `expected ten Builder provider requests, got ${result.provider.requestCount}`);
  assert.ok(result.sessions.length >= 5, JSON.stringify(result.sessions));
  assert.ok(result.permissions.filter(permission => permission.decision.outcome === 'allow_once' && permission.decision.tool_name === 'write').length >= 5);
  assert.ok(result.provider.gatewayRequests.some(request => request.role === 'reviewer'), 'the Reviewer role actually ran through the model gateway');
  assert.ok(result.dshUsage.every(item => item.usage.status === 'DSH_RECORDED'), JSON.stringify(result.dshUsage));
  assert.equal(result.runStatus.lastError, null, String(result.runStatus.lastError));
});

test('Batch C: two real Node processes recover across a price window and finish the formal project without replaying an UNKNOWN request', { skip: enabled ? false : 'PHASE4C1_REAL_DSH is not set', timeout: 600000 }, async t => {
  const project = await setupPhase4C1({
    tasks: [
      { key: 'files', costPolicy: 'IMMEDIATE' }, { key: 'files2', deps: ['files'], costPolicy: 'IMMEDIATE' }, { key: 'files3', deps: ['files'], costPolicy: 'IMMEDIATE' },
      { key: 'files4', deps: ['files2', 'files3'], costPolicy: 'DISCOUNT_REQUIRED' }, { key: 'files5', deps: ['files4'], costPolicy: 'DISCOUNT_REQUIRED' },
    ],
    formal: true, integration: true, maxConcurrentTasks: 2, cost: true,
  });
  t.after(() => project.setup.close());
  const first = runPhase4C1Host(project, {
    name: 'batch-c-window-1', maxConcurrentTasks: 2, clockStart: '2026-11-10T02:00:00.000Z',
    stopWhen: { completedCount: 3, deferredCount: 1, integrationState: 'ACCEPTED' }, timeoutMs: 350000, cost: true,
  });
  const firstResult = first.result as unknown as Result & { pid: number; dshPid: number; cost: { deferredTaskIds: string[]; decisions: { taskKey: string; type: string; tier: string; nextReviewAt: string | null }[] } | null; integration: { state: string; formalStatus: string } | null; attempts: { taskKey: string | null; status: string }[] };
  assert.ok(firstResult.tasks.filter(task => task.status === 'COMPLETED').length >= 3, JSON.stringify(firstResult.tasks));
  assert.equal(firstResult.integration?.state, 'ACCEPTED');
  assert.equal(firstResult.integration?.formalStatus, 'NONE');
  assert.ok(firstResult.cost?.deferredTaskIds.length === 1, JSON.stringify(firstResult.cost));
  const dDecision = firstResult.cost?.decisions.find(decision => decision.taskKey === 'files4');
  assert.equal(dDecision?.type, 'DEFER_UNTIL');
  assert.equal(dDecision?.tier, 'PEAK');
  assert.equal(dDecision?.nextReviewAt?.slice(0, 16), '2026-11-10T04:00');
  assert.equal(firstResult.attempts.filter(attempt => attempt.taskKey === 'files4').length, 0, 'deferred D has no Attempt in process 1');

  const second = runPhase4C1Host(project, {
    name: 'batch-c-window-2', maxConcurrentTasks: 2, clockStart: '2026-11-10T04:00:01.000Z',
    stopWhen: { completedCount: 5, formalStatus: 'READY_FOR_HUMAN_ACCEPTANCE' }, timeoutMs: 300000, cost: true,
  });
  const secondResult = second.result as unknown as Result & { pid: number; dshPid: number; integration: { state: string; formalStatus: string } | null; costReport: { json: { tasks: { accepted: number }; windows: { discountStarts: number; peakStarts: number }; delivery?: { formalStatus: string } } } };
  assert.notEqual(secondResult.pid, firstResult.pid, 'the second window ran in a separate Node process');
  assert.notEqual(secondResult.dshPid, firstResult.dshPid, 'the second window started a separate real DSH process');
  assert.ok(secondResult.tasks.every(task => task.status === 'COMPLETED' && task.accepted), JSON.stringify(secondResult.tasks));
  assert.equal(secondResult.integration?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(secondResult.costReport.json.tasks.accepted, 5);
  assert.equal(secondResult.costReport.json.windows.peakStarts, 3);
  assert.equal(secondResult.costReport.json.windows.discountStarts, 2);
  assert.equal(secondResult.costReport.json.delivery?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
});


