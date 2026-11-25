import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setupPhase4C1, runPhase4C1Host } from '../fixtures/phase4c1-scenario.js';

const enabled = process.env.PHASE4C3B_DSH_WORKERS === '1';

interface WorkerResult {
  dshPids: number[];
  mode: string;
  tasks: { key: string; status: string; accepted: boolean }[];
  sessions: { externalSessionId: string | null; status: string; workspaceAlias: string }[];
  provider: { requestCount: number; maxConcurrency: number; requests: { task_key: string | null; phase: string }[] };
  worktrees: { taskKey: string; attemptId: string; path: string; baseCommit: string }[];
  egress: { state: string; requests: number; rejections: number; unknowns: number; issued_credentials: number; budget_policy: string } | null;
  egressRecords: { type: string; valid: boolean; content: Record<string, unknown> }[];
  operations: { type: string; status: string }[];
  dispatches: { result: string | null; taskId: string }[];
}

test('Batch B: two managed DSH subprocesses execute independent Tasks with per-Session gateway credentials', { skip: enabled ? false : 'PHASE4C3B_DSH_WORKERS is not set', timeout: 300000 }, async t => {
  const project = await setupPhase4C1({ tasks: [{ key: 'files' }, { key: 'files2', deps: ['files'] }, { key: 'files3', deps: ['files'] }], formal: false, integration: false, maxConcurrentTasks: 2 });
  t.after(() => project.setup.close());
  const run = runPhase4C1Host(project, { name: 'phase4c3b-workers', maxConcurrentTasks: 2, stopWhen: { completedCount: 3 }, timeoutMs: 90000, sessionProcess: true });
  const result = run.result as unknown as WorkerResult;
  assert.equal(result.mode, 'LOCAL_PROVIDER_TEST_SESSION_PROCESS');
  assert.ok(result.tasks.every(task => task.status === 'COMPLETED' && task.accepted), JSON.stringify(result.tasks));
  assert.ok(result.sessions.length >= 3, JSON.stringify(result.sessions));
  assert.ok(result.sessions.every(session => session.status === 'CLOSED'), JSON.stringify(result.sessions));
  assert.equal(new Set(result.sessions.map(session => session.externalSessionId)).size, result.sessions.length, 'every Session has its own ACP identity');
  assert.ok(result.dshPids.length >= result.sessions.length + 1, `bootstrap plus one process per Session expected: ${JSON.stringify(result.dshPids)}`);
  assert.equal(new Set(result.dshPids).size, result.dshPids.length, 'each managed Session has a distinct OS process');

  // Two sibling Tasks ran in parallel in different worktrees.
  const siblings = result.worktrees.filter(tree => ['files2', 'files3'].includes(tree.taskKey));
  assert.equal(siblings.length, 2);
  assert.equal(new Set(siblings.map(tree => tree.path)).size, 2);
  assert.ok(result.provider.maxConcurrency >= 2, `Builder requests did not overlap: ${result.provider.maxConcurrency}`);

  // Every Builder provider request passed through the Host gateway and stayed with its own Task.
  assert.ok(result.egress, 'the Host gateway must be exposed');
  assert.equal(result.egress?.state, 'LISTENING');
  assert.equal(result.egress?.budget_policy, 'MONITOR_ONLY');
  assert.ok((result.egress?.requests ?? 0) >= 2);
  assert.equal(result.egress?.rejections, 0);
  assert.equal(result.egress?.unknowns, 0);
  assert.equal(result.egress?.issued_credentials, 0, 'per-Session credentials are revoked when the Session closes');
  const requests = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_REQUEST');
  assert.equal(requests.length, result.egress?.requests);
  assert.ok(requests.every(record => record.valid));
  const perTask = new Map<string, number>();
  for (const record of requests) perTask.set(String(record.content.task_id), (perTask.get(String(record.content.task_id)) ?? 0) + 1);
  assert.equal(perTask.size, 3, 'gateway requests are attributed to all three Tasks');
  assert.ok(result.operations.every(operation => operation.status === 'SUCCEEDED'), JSON.stringify(result.operations));
  assert.ok(result.dispatches.every(dispatch => dispatch.result === 'COMPLETION_CLAIM'));

  // Each worktree only contains its own approved artifact.
  for (const key of ['files', 'files2', 'files3']) {
    const tree = result.worktrees.find(item => item.taskKey === key)!;
    const diff = execFileSync('git', ['-C', tree.path, 'diff', '--name-only', tree.baseCommit, '--'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).filter(Boolean);
    assert.deepEqual(diff, [`${key}.json`], `${key} wrote outside its approved output`);
  }
});
