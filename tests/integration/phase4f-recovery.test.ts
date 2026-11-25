import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';
import { EvidenceBasedRecoveryService } from '../../src/application/agents/recovery.js';
import { OperationService } from '../../src/application/execution/operations.js';
import { WorkspaceFence, workspaceIdentity } from '../../src/infrastructure/persistence/sqlite/workspace-fence.js';
import type { OperationAdapter, OperationResponse } from '../../src/ports/operation-adapter.js';

const POLICY = { enabled: true as const, approvedBy: 'human:phase4f-owner', scope: 'APPROVED_LOCAL_PATCH_RECOVERY' as const, maxRecoveriesPerTask: 2 };

async function setup(t: import('node:test').TestContext, options: { process?: 'ALIVE' | 'EXITED' | 'UNKNOWN'; path?: string; write?: boolean; receipt?: boolean; foreignFence?: boolean; paidUnknown?: boolean } = {}) {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }], mode: 'response-lost', parallel: { maxConcurrentTasks: 1 } });
  f.start();
  await f.waitIdle(() => (f.status().lastError ?? '').includes('UNKNOWN'), 40000);
  f.stop();
  const task = f.core.tasks(f.version.id)[0]!;
  const head = f.kernel.store.atomic(tx => tx.list('execution_heads').find(item => item.taskId === task.id))!;
  const attempt = f.attempts.get(head.attemptId);
  const dispatch = f.agents.store.atomic(tx => tx.agentList('agent_dispatches').find(item => item.binding.attemptId === attempt.id))!;
  const session = f.agents.store.atomic(tx => tx.agentGet('agent_sessions', dispatch.sessionId));
  if (session.status !== 'CLOSED') await f.agents.closeSession(session.id, f.project.id);
  const binding = f.continuation.worktrees!.bindingFor(attempt.id)!;
  if (options.write !== false) writeFileSync(join(binding.worktreePath, options.path ?? 'files.json'), JSON.stringify({ preserved: true, taskKey: 'files' }));
  if (options.receipt !== false) f.evidence.recorder('RUNTIME_OBSERVATION', 'test-dsh-process').record({
    attemptId: attempt.id, operationId: null, evidenceType: 'AGENT_PROCESS_RECEIPT', content: { pid: 424242, startedAt: null },
  }, `test/receipt/${attempt.id}`);
  if (options.foreignFence) {
    const db = f.db, fence = new WorkspaceFence(db), identity = workspaceIdentity(binding.worktreePath);
    const rows = db.prepare("SELECT owner,generation FROM workspace_fences WHERE identity=? AND state IN ('HELD','QUARANTINED')").all(identity) as { owner: string; generation: number }[];
    for (const row of rows) fence.tryRelease({ identity, owner: String(row.owner), generation: Number(row.generation) });
    fence.acquire(binding.worktreePath, 'manual-writer/not-an-attempt');
  }
  let paidUnknownId: string | null = null;
  if (options.paidUnknown) {
    const price = f.budget.createPricing({ provider: 'provider', modelId: 'fake/model', currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: f.clock.now(), pricingVersion: 'recovery-price' }, 'recovery-price');
    const dummy: OperationAdapter = { id: 'dummy', provider: 'provider', capabilities: { idempotentSubmit: false, query: false }, submit: async (): Promise<OperationResponse> => { throw Error('transport lost'); }, query: async () => ({ outcome: 'STILL_UNKNOWN', externalOperationId: null, usage: null, detail: 'no query' }), cancel: async () => ({ isolated: false, detail: 'no cancel' }) };
    const service = new OperationService(f.kernel, f.evidence, f.budget, [dummy]);
    const operation = service.prepare({ attemptId: attempt.id, operationType: 'MODEL_INVOCATION', provider: 'provider', modelId: 'fake/model', idempotencyKey: 'lost-paid-model', payload: { request_id: 'lost-paid-model' }, paid: true, pricingSnapshotId: price.id, maxDispatches: 1 }, 'recovery-paid-prepare');
    const reserved = f.budget.reserve(operation.id, { inputTokens: 100, outputTokens: 50, cachedTokens: 0 }, 'recovery-paid-reserve');
    assert.equal(reserved.allowed, true, JSON.stringify(reserved));
    const dispatched = await service.dispatch(operation.id, { request_id: 'lost-paid-model' }, 'recovery-paid-dispatch', 5000);
    assert.equal(dispatched.status, 'UNKNOWN');
    paidUnknownId = operation.id;
  }
  const processCheck = async () => options.process ?? 'EXITED';
  const service = new EvidenceBasedRecoveryService({
    core: f.core, kernel: f.kernel, evidence: f.evidence, attempts: f.attempts, agents: f.agents,
    worktrees: f.continuation.worktrees!, operations: f.agents.operations, projectId: f.project.id, planId: f.plan.id,
    policy: POLICY, processCheck,
  });
  const attemptIds = () => f.kernel.store.atomic(tx => tx.list('task_attempts').filter(item => item.taskId === task.id).map(item => item.id));
  const dispatches = () => f.agents.store.atomic(tx => tx.agentList('agent_dispatches').length);
  const fenceState = (): string | null => (f.db.prepare('SELECT state FROM workspace_fences WHERE identity=?').get(workspaceIdentity(binding.worktreePath)) as { state?: string } | undefined)?.state ?? null;
  return { f, task, attempt, binding, service, attemptIds, dispatches, fenceState, paidUnknownId };
}

test('4F-C1: a proven local patch recovers automatically, preserves cost UNKNOWN and starts a new Attempt with the real diff', { timeout: 120000 }, async t => {
  const x = await setup(t, { paidUnknown: true });
  const beforeDispatches = x.dispatches();
  assert.equal(await x.service.scan(), 1, x.service.refusal ?? 'no refusal reason');
  const operation = x.f.kernel.store.atomic(tx => tx.list('external_operations').find(item => item.attemptId === x.attempt.id && item.operationType === 'AGENT_DISPATCH'))!;
  assert.equal(operation.status, 'FAILED');
  assert.equal(operation.reconciliationStatus, 'CONFIRMED_FAILED');
  assert.equal(x.f.attempts.get(x.attempt.id).status, 'FAILED');
  assert.equal(x.f.core.getTask(x.task.id).status, 'READY');
  assert.equal(x.fenceState(), 'RELEASED');
  assert.equal(x.dispatches(), beforeDispatches, 'the old prompt is never resent');
  const decisions = x.f.kernel.store.atomic(tx => tx.list('evidence_records').filter(item => item.evidenceType === 'AUTOMATIC_RECOVERY_DECISION'));
  assert.equal(decisions.length, 1);
  const decision = x.f.evidence.inspect(decisions[0]!).content as { facts: { changedPaths: { path: string; sha256: string }[]; head: string; baseCommit: string } };
  assert.equal(decision.facts.changedPaths[0]!.path, 'files.json');
  assert.match(decision.facts.changedPaths[0]!.sha256, /^[a-f0-9]{64}$/);
  assert.equal(decision.facts.head, decision.facts.baseCommit);
  if (x.paidUnknownId) {
    const paid = x.f.kernel.store.atomic(tx => tx.list('external_operations').find(item => item.id === x.paidUnknownId))!;
    assert.equal(paid.status, 'UNKNOWN', 'an unrelated paid UNKNOWN is left untouched');
    const reservation = x.f.kernel.store.atomic(tx => tx.list('budget_reservations').find(item => item.operationId === paid.id))!;
    assert.equal(reservation.status, 'UNKNOWN', 'provider cost is never zeroed by local recovery');
  }
  assert.equal(await x.service.scan(), 0, 'a second scan is a no-op');
});

test('4F-C5: the next Attempt receives the preserved real diff and failing-check evidence', { timeout: 120000 }, async t => {
  const x = await setup(t);
  assert.equal(await x.service.scan(), 1, x.service.refusal ?? 'no refusal reason');
  x.f.start();
  await x.f.waitIdle(() => x.attemptIds().length >= 2, 90000);
  x.f.stop();
  const resume = x.f.kernel.store.atomic(tx => tx.list('evidence_records').filter(item => item.evidenceType === 'WORKTREE_RESUME_SNAPSHOT'));
  assert.equal(resume.length, 1);
  const snapshot = x.f.evidence.inspect(resume[0]!).content as { diff: string; paths: { path: string }[]; instruction: string; previousAttemptId: string };
  assert.match(snapshot.diff, /preserved/);
  assert.equal(snapshot.paths[0]!.path, 'files.json');
  assert.equal(snapshot.previousAttemptId, x.attempt.id);
  assert.match(snapshot.instruction, /do not redo/);
  assert.equal(x.f.core.getTask(x.task.id).status === 'COMPLETED', false);
});

test('4F-C2: a still-live writer blocks automatic recovery', { timeout: 60000 }, async t => {
  const x = await setup(t, { process: 'ALIVE' });
  assert.equal(await x.service.scan(), 0);
  const operation = x.f.kernel.store.atomic(tx => tx.list('external_operations').find(item => item.attemptId === x.attempt.id && item.operationType === 'AGENT_DISPATCH'))!;
  assert.equal(operation.status, 'UNKNOWN');
  assert.equal(x.f.core.getTask(x.task.id).status !== 'READY', true);
  assert.notEqual(x.fenceState(), 'RELEASED');
});

test('4F-C3: an out-of-scope file blocks recovery', { timeout: 60000 }, async t => {
  const x = await setup(t, { path: 'outside.txt' });
  assert.equal(await x.service.scan(), 0);
  const operation = x.f.kernel.store.atomic(tx => tx.list('external_operations').find(item => item.attemptId === x.attempt.id && item.operationType === 'AGENT_DISPATCH'))!;
  assert.equal(operation.status, 'UNKNOWN');
  assert.notEqual(x.f.core.getTask(x.task.id).status, 'READY');
});

test('4F-C4: missing process evidence or a foreign hold keeps the fail-closed state', { timeout: 60000 }, async t => {
  const noReceipt = await setup(t, { receipt: false });
  assert.equal(await noReceipt.service.scan(), 0);
  assert.notEqual(noReceipt.f.core.getTask(noReceipt.task.id).status, 'READY');
  const foreign = await setup(t, { foreignFence: true });
  assert.equal(await foreign.service.scan(), 0);
  assert.notEqual(foreign.f.core.getTask(foreign.task.id).status, 'READY');
});
