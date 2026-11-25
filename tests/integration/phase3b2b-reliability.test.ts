import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';
import { AgentWorkspaceWriterFence, mergeBranch } from '../../src/index.js';

const dual = [
  { key: 'files' },
  { key: 'files2', deps: ['files'] },
  { key: 'files3', deps: ['files'] },
];

test('C1/C2: overlapping declared scopes degrade to safe serial execution and duplicate completion events add nothing', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dual, parallel: { maxConcurrentTasks: 2, peerDelayMs: 150, expectedPathsByTask: { files2: ['shared.json'], files3: ['shared.json'] } } });
  f.start();
  await f.waitIdle(() => f.status().completedTaskIds.length === 3, 150000);
  const windows = f.status().executionWindows;
  const b = windows.find(window => window.taskKey === 'files2')!, c = windows.find(window => window.taskKey === 'files3');
  assert.ok(c, 'C ran');
  assert.ok(!(b.startedAt < c!.endedAt && c!.startedAt < b.endedAt), 'declared overlapping scopes were not executed concurrently');
  assert.ok(f.status().parallelDegradations.some(reason => reason.includes('Overlapping modified paths')), JSON.stringify(f.status().parallelDegradations));
  const attempts = f.kernel.store.atomic(tx => tx.list('task_attempts').length);
  const aTaskId = f.core.tasks(f.version.id).find(task => task.spec.key === 'files')!.id;
  const aCompletion = f.kernel.store.atomic(tx => tx.repositories.events.list().find(event => event.eventType === 'task.completed' && event.aggregateId === aTaskId))!;
  assert.deepEqual(f.core.refreshFromEvent(aCompletion, 'duplicate-c2-1'), []);
  assert.deepEqual(f.core.refreshFromEvent(aCompletion, 'duplicate-c2-2'), []);
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').length), attempts, 'replayed completion created no Attempt');
  // Two writers that mistakenly target one physical Worktree are rejected by the
  // same shared fence; they are never silently allowed to write together.
  const fencePath = join(f.directory, 'fence-competition'); mkdirSync(fencePath);
  const fence = new AgentWorkspaceWriterFence(f.db);
  const binding = (operationId: string, sessionId: string) => ({ projectId: f.project.id, taskId: f.tasks[0]!.id, attemptId: f.tasks[0]!.id, executionGeneration: 1, operationId, sessionId, workspaceRoot: fencePath });
  const held = fence.acquire(binding(randomUUID(), randomUUID()));
  assert.throws(() => fence.acquire(binding(randomUUID(), randomUUID())), /Overlapping workspace is held|Workspace held/);
  fence.release(held);
  f.stop();
});

test('C3b: a crashed Worker process keeps UNKNOWN facts and is never replayed', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }], mode: 'disconnect', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 } });
  f.start();
  await f.waitIdle(() => (f.status().lastError ?? '').includes('UNKNOWN'), 60000);
  const tasks = f.core.tasks(f.version.id), attempts = f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === tasks[0]!.id));
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === attempts[0]!.id && operation.operationType === 'AGENT_DISPATCH'));
  assert.equal(operations.length, 1); assert.equal(operations[0]!.status, 'UNKNOWN'); assert.equal(operations[0]!.dispatchCount, 1);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === attempts[0]!.id && operation.operationType === 'AGENT_DISPATCH').length), 1, 'a crashed process is never replayed');
  const tree = f.status().worktrees[0]!;
  assert.ok(tree.commit === null); assert.ok(existsSync(tree.path), 'the Worktree with unresolved side effects is retained');
  f.stop();
});

test('C3/C6: a lost Worker stays UNKNOWN, an independent Ready Task still finishes, and its Worktree is not deleted', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dual, parallel: { maxConcurrentTasks: 2, peerDelayMs: 150, modesByTask: { files2: 'response-lost' } } });
  f.start();
  await f.waitIdle(() => {
    const tasks = f.core.tasks(f.version.id);
    return tasks.some(task => task.spec.key === 'files' && task.status === 'COMPLETED') && tasks.some(task => task.spec.key === 'files3' && task.status === 'COMPLETED') && (f.status().lastError ?? '').includes('UNKNOWN');
  }, 120000);
  const tasks = f.core.tasks(f.version.id), b = tasks.find(task => task.spec.key === 'files2')!;
  assert.notEqual(b.status, 'COMPLETED');
  const attempts = f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === b.id));
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === attempts[0]!.id && operation.operationType === 'AGENT_DISPATCH'));
  assert.equal(operations.length, 1); assert.equal(operations[0]!.status, 'UNKNOWN'); assert.equal(operations[0]!.dispatchCount, 1);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === attempts[0]!.id && operation.operationType === 'AGENT_DISPATCH').length), 1, 'UNKNOWN was not blindly resent');
  const tree = f.status().worktrees.find(item => item.taskKey === 'files2')!;
  assert.ok(tree.commit === null, 'failed Worker has no accepted commit');
  const cleanup = f.continuation.worktrees!.cleanup(attempts[0]!.id);
  assert.equal(cleanup.removed, false);
  assert.ok(['UNKNOWN_OPERATION', 'ATTEMPT_NOT_ENDED'].includes(cleanup.reason), cleanup.reason);
  const fences = f.db.prepare('SELECT state FROM workspace_fences WHERE identity=?').all(tree.path.toLowerCase()) as { state: string }[];
  assert.ok(fences.some(row => row.state !== 'RELEASED'), 'the unresolved Writer hold is kept conservative');
  f.stop();
});

test('C4: accepted B/C branches that conflict in integration never become an integration acceptance and D stays blocked', { timeout: 180000 }, async t => {
  const tasks = [
    { key: 'files' },
    { key: 'files2', deps: ['files'] },
    { key: 'files3', deps: ['files'] },
    { key: 'files4', deps: ['files2', 'files3'] },
  ];
  const f = await autonomyFixture(t, { tasks, parallel: { maxConcurrentTasks: 2, peerDelayMs: 200, gateTaskKey: 'files4', artifactNameByTask: { files2: 'shared', files3: 'shared' } } });
  f.start();
  await f.waitIdle(() => {
    const current = f.core.tasks(f.version.id);
    return current.filter(task => ['files2', 'files3'].includes(task.spec.key)).every(task => task.status === 'COMPLETED') && f.status().integration?.state === 'CONFLICT';
  }, 150000);
  const current = f.core.tasks(f.version.id), d = current.find(task => task.spec.key === 'files4')!;
  assert.equal(d.status, 'PENDING', 'integration-gated D is not released by a conflicting integration');
  assert.equal(f.status().integration?.state, 'CONFLICT');
  assert.equal(f.kernel.store.atomic(tx => tx.repositories.events.list().filter(event => event.eventType === 'delivery.integration_accepted').length), 0);
  const conflict = f.kernel.store.atomic(tx => tx.list('evidence_records').find(record => record.evidenceType === 'INTEGRATION_CONFLICT'));
  assert.ok(conflict, 'conflict Evidence was preserved');
  const content = f.evidence.inspect(conflict!).content as { conflictPaths?: string[]; taskKey?: string };
  assert.ok(content.conflictPaths?.includes('shared.json'), JSON.stringify(content));
  const worktrees = f.status().worktrees;
  assert.ok(worktrees.every(tree => tree.commit), 'both accepted Task commits are retained');
  const head = f.status().integration!.head;
  assert.ok(head, 'integration branch retains the successful merge prefix');
  f.stop();
});

test('C5: a PlanVersion activated while B/C run cannot receive old-plan results or an integration acceptance', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dual, parallel: { maxConcurrentTasks: 2, peerDelayMs: 1200 } });
  f.start();
  await f.waitIdle(() => {
    const current = f.core.tasks(f.version.id);
    const a = current.find(task => task.spec.key === 'files')!;
    return a.status === 'COMPLETED' && f.status().activeTaskIds.length > 0;
  }, 120000);
  const next = f.core.createVersion(f.plan.id, f.version.id, f.version.snapshot, 'parallel-v3');
  f.core.approveVersion(next.id, next.rowVersion, next.contentHash, 'owner', 'parallel-v3-approval');
  f.core.activateVersion(next.id, f.version.id, 'parallel-v3-activate');
  await new Promise(resolve => setTimeout(resolve, 2500));
  const v3 = f.core.tasks(next.id);
  assert.ok(v3.every(task => task.status !== 'COMPLETED' && task.acceptanceId === null), JSON.stringify(v3.map(task => [task.spec.key, task.status, task.reason])));
  assert.equal(f.kernel.store.atomic(tx => tx.repositories.events.list().filter(event => event.planVersionId === next.id && event.eventType === 'delivery.integration_accepted').length), 0, 'old integration facts cannot accept a new plan');
  const oldAcceptances = f.kernel.store.atomic(tx => tx.repositories.events.list().filter(event => event.eventType === 'delivery.integration_accepted' && event.planVersionId === f.version.id));
  assert.ok(oldAcceptances.every(event => event.planVersionId === f.version.id));
  assert.ok(v3.every(task => task.acceptanceId === null), 'no old Task acceptance was imported into v3');
  f.stop();
});

test('C4 unit: a real Git merge conflict is reported, aborted, and leaves neither side overwritten', () => {
  const repository = join(tmpdir(), `agentflow-conflict-${randomUUID()}`);
  mkdirSync(repository);
  const git = (args: readonly string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git(['init', '-b', 'main']);
  writeFileSync(join(repository, 'shared.txt'), 'base\n');
  git(['add', 'shared.txt']); git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['checkout', '-b', 'task/b']); writeFileSync(join(repository, 'shared.txt'), 'from-b\n');
  git(['add', 'shared.txt']); git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'b']);
  git(['checkout', 'main']); git(['checkout', '-b', 'task/c']); writeFileSync(join(repository, 'shared.txt'), 'from-c\n');
  git(['add', 'shared.txt']); git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'c']);
  git(['checkout', 'main']); git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'merge', '--no-ff', '-m', 'merge-b', 'task/b']);
  const before = git(['rev-parse', 'HEAD']);
  const outcome = mergeBranch(repository, 'task/c', 'merge-c');
  assert.equal(outcome.status, 'CONFLICT');
  assert.deepEqual([...outcome.conflictPaths], ['shared.txt']);
  assert.equal(git(['rev-parse', 'HEAD']), before, 'conflict left the integration history unchanged');
  assert.equal(readFileSync(join(repository, 'shared.txt'), 'utf8').trim(), 'from-b', 'the accepted B content was not discarded or replaced');
  assert.ok(git(['rev-parse', '--verify', 'task/c']), 'C branch is retained');
  assert.equal(git(['rev-parse', 'task/c']).length, 40);
  assert.ok(base.length === 40);
});
