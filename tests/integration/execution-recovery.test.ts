import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executionFixture } from '../fixtures/execution-helpers.js';
import type { ExecutionFixture } from '../fixtures/execution-helpers.js';
import type { TaskAttempt } from '../../src/index.js';
const payload = { inputId: 'file-0', inputHash: 'a'.repeat(64) }, estimate = { inputTokens: 120, outputTokens: 30, cachedTokens: 0 };
function prepare(f: ExecutionFixture, a: TaskAttempt, key = 'paid') {
    const op = f.operations.prepare({ attemptId: a.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: key, payload, paid: true, pricingSnapshotId: f.price.id }, `${key}/prepare`);
    assert.equal(f.budget.reserve(op.id, estimate, `${key}/reserve`).allowed, true);
    return op;
}
for (const mode of ['crash-before', 'crash-after'])
    test(`${mode}: real process exit leaves durable dispatch; recovery fences it and retains cost`, async (t) => {
        const f = executionFixture(t, { model: true, idempotent: false }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a), before = f.adapter.calls();
        const p = spawnSync(process.execPath, [fileURLToPath(new URL('../fixtures/execution-process-worker.js', import.meta.url)), mode, f.path, op.id, f.clock.now(), 'crash-send'], { encoding: 'utf8', windowsHide: true });
        assert.equal(p.status, mode === 'crash-before' ? 42 : 41, p.stderr);
        assert.equal(f.operations.get(op.id).status, 'DISPATCHING');
        assert.equal(f.adapter.calls() - before, mode === 'crash-before' ? 0 : 1);
        f.clock.advance(31000);
        assert.equal(f.operations.recover(), 1);
        assert.equal(f.operations.get(op.id).status, 'UNKNOWN');
        assert.equal(f.attempts.get(a.id).status, 'UNKNOWN');
        assert.equal(f.core.getTask(f.task.id).status, 'BLOCKED');
        assert.equal(f.budget.unresolved()[0]?.actualCost, null);
        await assert.rejects(f.operations.dispatch(op.id, payload, 'blind-resend'), /cannot dispatch|not prepared/);
        assert.throws(() => f.operations.authorizeRetry(op.id, 'blind-retry'), /must be reconciled/);
        const result = await f.operations.reconcile(op.id, 'query');
        assert.equal(result.status, mode === 'crash-before' ? 'PREPARED' : 'SUCCEEDED');
        if (mode === 'crash-before')
            assert.equal(f.budget.balance(f.account.id).held, 180);
        else
            assert.equal(f.budget.balance(f.account.id).spent, 130);
        await f.agent.isolate(a, 'isolate');
        const paused = f.core.getTask(f.task.id);
        f.core.transition(paused.id, paused.rowVersion, 'READY', 'Explicit recovery after driver isolation', { blockResolved: true, quiescent: true }, 'retry-ready');
        const next = await f.agent.begin(f.task.id, 'new-attempt');
        assert.equal(next.attemptNumber, 2);
        assert.ok(next.executionGeneration > a.executionGeneration);
        assert.throws(() => f.operations.markUnknown(op.id, 1, 'old worker result', 'stale-worker'), /fencing token changed/);
    });
test('provider without query capability enters manual review; human proof is separate and cost remains held', async (t) => {
    const f = executionFixture(t, { model: true, query: false, idempotent: false }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a);
    f.adapter.scenario = 'ACCEPTED_RESPONSE_LOST';
    await f.operations.dispatch(op.id, payload, 'send');
    assert.equal((await f.operations.reconcile(op.id, 'query')).status, 'MANUAL_REVIEW');
    assert.throws(() => f.operations.authorizeRetry(op.id, 'retry'), /must be reconciled/);
    assert.equal(f.budget.balance(f.account.id).held, 180);
    const content = { operationId: op.id, provider: op.provider, requestFingerprint: op.requestFingerprint, outcome: 'CONFIRMED_SUCCEEDED', detail: 'Human verified external receipt; usage still unknown' };
    const self = f.evidence.recorder('AGENT_SELF_REPORT', 'agent').record({ attemptId: a.id, operationId: op.id, evidenceType: 'OPERATION_RECONCILIATION', content }, 'self-proof');
    assert.throws(() => f.operations.resolveManual(op.id, self.id, 'resolve-self'), /human reconciliation/);
    const human = f.evidence.recorder('HUMAN_CONFIRMATION', 'test-controller').record({ attemptId: a.id, operationId: op.id, evidenceType: 'OPERATION_RECONCILIATION', content }, 'human-proof');
    assert.equal(f.operations.resolveManual(op.id, human.id, 'resolve-human').status, 'SUCCEEDED');
    assert.equal(f.budget.unresolved()[0]?.actualCost, null);
});
test('idempotent resend preserves provider key/fingerprint and never duplicates external effect', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a), before = f.adapter.calls();
    f.adapter.scenario = 'ACCEPTED_RESPONSE_LOST';
    await f.operations.dispatch(op.id, payload, 'send');
    f.operations.authorizeRetry(op.id, 'authorize');
    f.adapter.scenario = 'NORMAL';
    await assert.rejects(f.operations.dispatch(op.id, { changed: true }, 'changed'), /fingerprint changed/);
    await f.operations.dispatch(op.id, payload, 'resend');
    assert.equal(f.adapter.calls() - before, 1);
    assert.equal(f.operations.get(op.id).dispatchCount, 2);
    await f.operations.dispatch(op.id, payload, 'resend');
    assert.equal(f.adapter.calls() - before, 1);
    assert.equal(f.budget.ledger().filter(l => l.kind === 'SETTLE').length, 1);
});
test('provider confirms not sent before unsafe retry; still unknown never releases partial usage', async (t) => {
    const f = executionFixture(t, { model: true, idempotent: false }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a);
    f.adapter.scenario = 'NOT_SENT';
    await f.operations.dispatch(op.id, payload, 'send');
    assert.equal((await f.operations.reconcile(op.id, 'query')).status, 'PREPARED');
    f.adapter.scenario = 'STILL_UNKNOWN';
    await f.operations.dispatch(op.id, payload, 'resend');
    f.clock.advance(31000);
    f.operations.recover();
    assert.equal((await f.operations.reconcile(op.id, 'query-again')).status, 'UNKNOWN');
    assert.equal(f.budget.balance(f.account.id).held, 180);
    assert.equal(f.budget.balance(f.account.id).spent, 0);
});
test('known failed invocation settles billing then retry uses new reservation without duplicate debit', async (t) => {
    const f = executionFixture(t, { model: true, idempotent: false }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a);
    f.adapter.scenario = 'FAILED';
    assert.equal((await f.operations.dispatch(op.id, payload, 'send')).status, 'FAILED');
    assert.equal(f.budget.balance(f.account.id).spent, 130);
    f.operations.authorizeRetry(op.id, 'retry');
    f.budget.reserve(op.id, estimate, 'reserve-again');
    f.adapter.scenario = 'NORMAL';
    await f.operations.dispatch(op.id, payload, 'resend');
    assert.equal(f.budget.balance(f.account.id).spent, 260);
    assert.equal(f.budget.ledger().filter(l => l.kind === 'SETTLE').length, 2);
});
test('crash between terminal response commit and cost settlement is recovered as unknown billing', async (t) => {
    const f = executionFixture(t, { model: true, idempotent: false }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a);
    const p = spawnSync(process.execPath, [fileURLToPath(new URL('../fixtures/execution-process-worker.js', import.meta.url)), 'crash-after-result', f.path, op.id, f.clock.now(), 'crash-send'], { encoding: 'utf8', windowsHide: true });
    assert.equal(p.status, 43, p.stderr);
    assert.equal(f.operations.get(op.id).status, 'SUCCEEDED');
    assert.equal(f.budget.unresolved()[0]?.status, 'HELD');
    assert.equal(f.operations.recover(), 1);
    assert.equal(f.budget.unresolved()[0]?.status, 'UNKNOWN');
    assert.equal(f.budget.balance(f.account.id).blocked, true);
    await f.operations.reconcileCost(op.id, 'usage-query');
    assert.equal(f.budget.balance(f.account.id).spent, 130);
    assert.equal(f.budget.balance(f.account.id).held, 0);
});
test('confirmed no-send cancellation releases hold once with proven zero usage', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a);
    f.adapter.scenario = 'NOT_SENT';
    await f.operations.dispatch(op.id, payload, 'send');
    await f.operations.reconcile(op.id, 'query');
    f.operations.cancelPrepared(op.id, 'cancel');
    f.operations.cancelPrepared(op.id, 'cancel');
    assert.equal(f.operations.get(op.id).status, 'CANCELLED');
    assert.equal(f.budget.balance(f.account.id).held, 0);
    assert.equal(f.budget.ledger().filter(l => l.kind === 'SETTLE').length, 1);
    assert.equal(f.budget.ledger().at(-1)?.actualCost, 0);
});
test('Agent driver lease expiration is detected even with no outstanding model operation', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin');
    f.clock.advance(3600001);
    assert.equal(f.operations.recover(), 1);
    assert.equal(f.attempts.get(a.id).status, 'UNKNOWN');
    assert.equal(f.core.getTask(f.task.id).status, 'BLOCKED');
    assert.equal(f.operations.list(a.id)[0]?.status, 'SUCCEEDED');
});
test('repeated lost idempotent responses are bounded by maximum dispatch count', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin'), op = prepare(f, a), before = f.adapter.calls();
    f.adapter.scenario = 'ACCEPTED_RESPONSE_LOST';
    for (let i = 0; i < 3; i++) {
        if (i)
            f.operations.authorizeRetry(op.id, `authorize-${i}`);
        await f.operations.dispatch(op.id, payload, `send-${i}`);
    }
    assert.throws(() => f.operations.authorizeRetry(op.id, 'exhausted'), /Dispatch limit/);
    assert.equal(f.adapter.calls() - before, 1);
    assert.equal(f.budget.balance(f.account.id).held, 180);
});
