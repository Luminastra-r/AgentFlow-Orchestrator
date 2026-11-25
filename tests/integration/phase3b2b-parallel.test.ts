import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

const dual = [
  { key: 'files' },
  { key: 'files2', deps: ['files'] },
  { key: 'files3', deps: ['files'] },
];

test('Batch A: two READY Tasks run in real Git Worktrees with overlapping execution time', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, { tasks: dual, parallel: { maxConcurrentTasks: 2, peerDelayMs: 300 } });
  const status = f.status();
  assert.equal(status.readyTaskIds.length, 1, 'only Task A is initially Ready');
  assert.equal(status.maxConcurrentTasks, 2);
  f.start();
  await f.waitIdle(() => f.status().completedTaskIds.length === 3, 150000);
  const tasks = f.core.tasks(f.version.id);
  assert.ok(tasks.every(task => task.status === 'COMPLETED' && task.acceptanceId), JSON.stringify(tasks.map(task => [task.spec.key, task.status, task.reason])));
  const sessionRows = f.agents.store.atomic(tx => tx.agentList('agent_sessions'));
  const initialSessions = sessionRows.filter(session => session.creationKey.startsWith('auto/builder-session/'));
  assert.equal(initialSessions.length, 3, 'exactly one pre-created Builder Session per Task, never an unused duplicate');
  assert.ok(sessionRows.every(session => session.status === 'CLOSED'), JSON.stringify(sessionRows.map(session => [session.creationKey, session.status])));
  const sessionDispatches = f.agents.store.atomic(tx => tx.agentList('agent_dispatches'));
  for (const session of sessionRows) assert.ok(sessionDispatches.some(dispatch => dispatch.sessionId === session.id), `Session ${session.creationKey} was actually used`);

  const worktrees = f.status().worktrees;
  assert.equal(worktrees.length, 3);
  assert.equal(new Set(worktrees.map(tree => tree.path)).size, 3, 'every Task owns a distinct real Worktree');
  assert.equal(new Set(worktrees.map(tree => tree.branch)).size, 3);
  for (const tree of worktrees) {
    assert.ok(existsSync(tree.path), `Worktree ${tree.path} exists`);
    assert.ok(tree.commit, 'accepted work is committed on the Task branch');
    assert.ok(readFileSync(join(tree.path, tree.taskKey + '.json')).length > 0);
  }
  const b = worktrees.find(tree => tree.taskKey === 'files2')!, c = worktrees.find(tree => tree.taskKey === 'files3')!;
  assert.equal(b.baseCommit, c.baseCommit, 'B and C branch from the same integrated A baseline');
  assert.notEqual(b.baseCommit, f.baseCommit, 'A was integrated before B/C branched');
  assert.ok(existsSync(join(b.path, 'files2.json')) && !existsSync(join(b.path, 'files3.json')));
  assert.ok(existsSync(join(c.path, 'files3.json')) && !existsSync(join(c.path, 'files2.json')));

  // Overlap uses real wall-clock execution windows, not merely two Session rows.
  const attempts = f.kernel.store.atomic(tx => tx.list('task_attempts'));
  const windows = f.status().executionWindows;
  const bw = windows.find(window => window.taskKey === 'files2'), cw = windows.find(window => window.taskKey === 'files3');
  assert.ok(bw && cw, 'B and C execution windows are recorded');
  assert.ok(bw!.startedAt < cw!.endedAt && cw!.startedAt < bw!.endedAt, `B/C overlap expected: B=${JSON.stringify(bw)} C=${JSON.stringify(cw)}`);
  const events = windows.flatMap(window => [{ at: window.startedAt, delta: 1 }, { at: window.endedAt, delta: -1 }]).sort((a, b) => a.at.localeCompare(b.at) || a.delta - b.delta);
  let active = 0, peak = 0;
  for (const event of events) { active += event.delta; peak = Math.max(peak, active); }
  assert.equal(peak, 2, 'actual peak concurrency is exactly the configured two slots');

  const fences = f.db.prepare('SELECT identity,state FROM workspace_fences').all() as { identity: string; state: string }[];
  for (const tree of [b, c]) {
    const identity = tree.path.toLowerCase();
    assert.ok(fences.some(row => row.identity === identity && row.state === 'RELEASED'), `Fence released for ${tree.path}`);
  }
  const evidence = f.kernel.store.atomic(tx => tx.list('evidence_records'));
  for (const task of tasks) {
    const attemptIds = attempts.filter(attempt => attempt.taskId === task.id).map(attempt => attempt.id);
    assert.ok(evidence.filter(record => record.attemptId !== undefined && attemptIds.includes(record.attemptId)).length > 0, `Evidence attributed to ${task.spec.key}`);
  }
  assert.ok(f.budget.ledger().length > 0, 'usage is attributed through the existing ledger');
  assert.equal(f.status().parallelDegradations.length, 0, 'B/C declared disjoint scopes, so no degraded execution is needed');
  f.stop();
});
