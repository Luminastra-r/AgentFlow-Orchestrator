import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupAutonomyProject, childConfig } from '../fixtures/phase3b3-setup.js';

interface ChildResult {
  pid: number; runStatus: { lastError: string | null; repairsIssued: number; humanActionsOpen: number }; tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  decisions: { type: string; taskId: string | null; trigger: string }[];
  humanActions: { requestId: string; taskKey: string | null; status: string; decision: string | null; additionalRepairs: number }[];
  operations: { type: string; status: string; dispatchCount: number; attemptId: string }[];
  attempts: { taskKey: string | null; status: string; generation: number }[];
  ledger: number; evidence: number; elapsedMs: number;
  view: { readyTaskKeys: string[]; runningTaskKeys: string[]; blockedTaskKeys: string[]; completedTaskKeys: string[]; accepted: { taskKey: string; acceptanceId: string }[]; waitingForHuman: { requestId: string; taskId: string | null; problem: string; requiredDecision: string }[]; unknownOperationIds: string[]; worktrees: { taskKey: string; path: string; fence: string; writerClosed: boolean }[]; budget: { accountId: string; blocked: boolean; available: number }[]; nextLegalAction: string; planVersionId: string | null };
  dispatchCounts: { attemptId: string; status: string; dispatchCount: number }[];
  fences: { identity: string; state: string }[];
}
function runHost(t: TestContext, directory: string, name: string, config: Record<string, unknown>): ChildResult {
  const configPath = join(directory, `${name}.json`), resultPath = join(directory, `${name}-result.json`);
  writeFileSync(configPath, JSON.stringify({ ...config, resultPath }));
  const script = fileURLToPath(new URL('../fixtures/phase3b3-host-process.js', import.meta.url));
  execFileSync(process.execPath, [script, configPath], { cwd: directory, encoding: 'utf8', timeout: 180000, stdio: process.env.B3_DEBUG ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as ChildResult;
  t.diagnostic(`${name}: pid=${result.pid} tasks=${result.tasks.map(task => `${task.key}:${task.status}${task.reason ? ':' + task.reason.slice(0, 120) : ''}`).join(',')} human=${result.humanActions.length} ops=${result.operations.length} error=${result.runStatus.lastError}`);
  return result;
}

test('Batch C: coordination state is recovered from SQLite by a new process and safe Ready work continues without replaying UNKNOWN work', { timeout: 300000 }, async t => {
  const setup = await setupAutonomyProject({
    tasks: [{ key: 'files' }, { key: 'files2', deps: ['files'] }, { key: 'files3' }],
    modesByTask: { files3: 'response-lost' }, reviewModeByTask: { files: 'changes_once', files2: 'changes_once', files3: 'pass' },
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 3, maxAttemptsPerTask: 3, perTask: { files: 0 } }, peerDelayMs: 120,
  });
  t.after(() => setup.close());

  // Process 1: A exhausts its zero-repair budget, C loses an external response.
  const first = runHost(t, setup.directory, 'process-1', childConfig(setup, {
    stopWhen: { minHumanActions: 2, anyUnknownOperation: true }, timeoutMs: 60000,
  }));
  assert.equal(first.tasks.find(task => task.key === 'files')!.status, 'BLOCKED');
  assert.equal(first.tasks.find(task => task.key === 'files2')!.status, 'PENDING');
  assert.notEqual(first.tasks.find(task => task.key === 'files3')!.status, 'COMPLETED');
  assert.equal(first.humanActions.filter(view => view.taskKey === 'files' && view.status === 'OPEN').length, 1);
  const unknownRequest = first.humanActions.find(view => view.taskKey === 'files3' && view.status === 'OPEN');
  assert.ok(unknownRequest, JSON.stringify(first.humanActions));
  assert.ok(first.operations.some(operation => operation.type === 'AGENT_DISPATCH' && operation.status === 'UNKNOWN' && operation.dispatchCount === 1));

  // Process 2 is a new OS process over the same database. A trusted operator
  // resolves the escalation; the UNKNOWN request must stay open and unreplayed.
  const second = runHost(t, setup.directory, 'process-2', childConfig(setup, {
    humanDecisions: [{ taskKey: 'files', decision: 'AUTHORIZE_REPAIR', additionalRepairs: 1, actor: 'owner', note: 'One explicitly authorized bounded repair after restart' }],
    stopWhen: { completedCount: 2 }, timeoutMs: 120000,
  }));
  assert.notEqual(second.pid, first.pid, 'recovery ran in a genuinely separate process');
  const byKey = Object.fromEntries(second.tasks.map(task => [task.key, task]));
  assert.equal(byKey.files!.status, 'COMPLETED');
  assert.equal(byKey.files2!.status, 'COMPLETED');
  assert.equal(byKey.files2!.accepted, true);
  assert.notEqual(byKey.files3!.status, 'COMPLETED', 'UNKNOWN work is never treated as complete');

  // No duplicate external request: the original UNKNOWN dispatch is still the only one.
  const unknownAttempt = first.operations.find(operation => operation.status === 'UNKNOWN' && operation.type === 'AGENT_DISPATCH')!.attemptId;
  const unknownDispatch = second.dispatchCounts.filter(operation => operation.attemptId === unknownAttempt);
  assert.equal(unknownDispatch.length, 1);
  assert.equal(unknownDispatch[0]!.dispatchCount, 1, 'an interrupted external request was not resent');
  assert.equal(unknownDispatch[0]!.status, 'UNKNOWN');

  // The escalation survived the restart; only the authorized one is resolved.
  const filesRequest = second.humanActions.find(view => view.taskKey === 'files')!;
  assert.equal(filesRequest.status, 'RESOLVED');
  assert.equal(filesRequest.decision, 'AUTHORIZE_REPAIR');
  assert.equal(filesRequest.additionalRepairs, 1);
  assert.equal(second.humanActions.find(view => view.requestId === unknownRequest!.requestId)!.status, 'OPEN', 'the pending human item was not lost');
  assert.ok(second.view.waitingForHuman.some(item => item.requestId === unknownRequest!.requestId));

  // A retried Task reuses its settled Worktree, with a new Attempt generation.
  const filesAttempts = second.attempts.filter(attempt => attempt.taskKey === 'files');
  assert.ok(filesAttempts.length >= 2, JSON.stringify(filesAttempts));
  assert.ok(filesAttempts.some(attempt => attempt.generation === 2 && attempt.status === 'SUCCEEDED'));
  assert.equal(filesAttempts.filter(attempt => attempt.generation === 1)[0]!.status, 'FAILED');
  const files3Worktree = second.view.worktrees.find(tree => tree.taskKey === 'files3')!;
  assert.ok(files3Worktree, 'the UNKNOWN Worktree is still recorded');
  const files3Fence = second.fences.find(row => row.identity === files3Worktree.path.toLowerCase());
  assert.notEqual(files3Fence?.state, 'RELEASED', 'the UNKNOWN work keeps a conservative hold');

  // Coordination facts are rebuilt from the database, not from chat history.
  assert.equal(second.view.planVersionId, setup.version.id);
  assert.ok(second.view.completedTaskKeys.includes('files') && second.view.completedTaskKeys.includes('files2'));
  assert.ok(second.view.unknownOperationIds.length > 0);
  assert.ok(second.view.accepted.some(item => item.taskKey === 'files') && second.view.accepted.some(item => item.taskKey === 'files2'));
  assert.match(second.view.nextLegalAction, /Human Action|Reconcile|Await/);
  assert.ok(second.view.budget.every(account => !account.blocked));

  // Budget, usage and Evidence accumulated by process 1 were not reset.
  assert.ok(second.ledger >= first.ledger, `${first.ledger} -> ${second.ledger}`);
  assert.ok(second.evidence >= first.evidence, `${first.evidence} -> ${second.evidence}`);
  assert.ok(second.view.budget.some(account => account.available > 0));

  // Decisions are durable across the restart, including the pre-restart escalation.
  assert.ok(first.decisions.some(decision => decision.type === 'WAIT_FOR_HUMAN'));
  assert.ok(second.decisions.some(decision => decision.type === 'WAIT_FOR_HUMAN'));
  assert.ok(second.decisions.some(decision => decision.type === 'RESUME_APPROVED_WORK'));
});
