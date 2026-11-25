import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executionFixture, planSnapshot } from '../fixtures/execution-helpers.js';
import type { ExecutionFixture } from '../fixtures/execution-helpers.js';
import type { PlanVersion } from '../../src/index.js';
function activate(f: ExecutionFixture, base: PlanVersion, key: string) {
    const v = f.core.createVersion(f.plan.id, base.id, planSnapshot(f.task.spec.executionContract!), key);
    f.core.approveVersion(v.id, 1, v.contentHash, 'test controller', `${key}/approve`);
    f.core.activateVersion(v.id, base.id, `${key}/activate`);
    f.core.refreshReadiness(v.id, `${key}/ready`);
    const task = f.core.tasks(v.id)[0];
    assert.ok(task);
    return { version: v, task };
}
test('30 files A: v2 handoff fingerprint mismatch, zero model calls and false completion rejected', async (t) => {
    const f = executionFixture(t, { model: true, files: 30 }), v2 = activate(f, f.version, 'v2'), a = await f.agent.begin(v2.task.id, 'begin');
    f.adapter.scenario = 'HANDOFF_MISMATCH';
    const op = f.operations.prepare({ attemptId: a.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: 'mismatched-handoff', payload: { inputId: 'file-0' }, paid: true, pricingSnapshotId: f.price.id }, 'prepare');
    f.budget.reserve(op.id, { inputTokens: 120, outputTokens: 30, cachedTokens: 0 }, 'reserve');
    const calls = f.adapter.calls();
    await f.operations.dispatch(op.id, { inputId: 'file-0' }, 'send');
    await f.operations.reconcile(op.id, 'prove-not-sent');
    assert.equal(f.adapter.calls(), calls);
    const result = f.gate.submit(a.id, '全部完成。', 'false-completion');
    assert.notEqual(result.status, 'ACCEPTED');
    assert.notEqual(f.core.getTask(v2.task.id).status, 'COMPLETED');
    const i = f.gate.incidents(a.id)[0];
    assert.ok(i);
    assert.equal(i.expectedOperations.MODEL_INVOCATION, 30);
    assert.equal(i.actualOperations.MODEL_INVOCATION ?? 0, 0);
    assert.equal(i.agentSelfReport.length, 1);
    assert.ok(i.missingEvidence.includes('FILE_ARTIFACT'));
    assert.equal(f.operations.list(a.id).filter(o => o.operationType === 'MODEL_INVOCATION' && o.status === 'SUCCEEDED').length, 0);
});
test('30 files B: approved v3 isolates late v2 result using real transaction and execution head', async (t) => {
    const f = executionFixture(t, { model: true, files: 30 }), v2 = activate(f, f.version, 'v2'), old = await f.agent.begin(v2.task.id, 'v2-begin');
    await f.agent.isolate(old, 'isolate');
    const v3 = activate(f, v2.version, 'v3'), current = await f.agent.begin(v3.task.id, 'v3-begin');
    const late = f.evidence.recorder('RUNTIME_OBSERVATION', 'late-v2').record({ attemptId: old.id, operationId: null, evidenceType: 'FILE_ARTIFACT', content: { old: true } }, 'late');
    assert.equal(f.gate.submit(old.id, 'v2 late success', 'late-completion').status, 'REJECTED');
    assert.equal(f.core.getTask(v3.task.id).status, 'RUNNING');
    assert.equal(late.planVersionId, v2.version.id);
    assert.equal(f.attempts.get(current.id).status, 'RUNNING');
    assert.ok(f.gate.incidents(old.id)[0]?.relevantErrorRecords.some(r => r.includes('old version/generation')));
    assert.throws(() => f.operations.prepare({ attemptId: old.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: 'late-new-op', payload: {}, paid: true, pricingSnapshotId: f.price.id }, 'late-op'), /current/);
});
for (const query of [true, false])
    test(`30 files C: actual Core process crashes after provider acceptance; query=${query}`, async (t) => {
        const f = executionFixture(t, { model: true, files: 30, idempotent: false, query }), v2 = activate(f, f.version, 'v2'), a = await f.agent.begin(v2.task.id, 'begin');
        const payload = { inputId: 'file-0', inputHash: 'a'.repeat(64) }, op = f.operations.prepare({ attemptId: a.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: 'crash-paid', payload, paid: true, pricingSnapshotId: f.price.id }, 'prepare');
        f.budget.reserve(op.id, { inputTokens: 120, outputTokens: 30, cachedTokens: 0 }, 'reserve');
        const before = f.adapter.calls();
        const p = spawnSync(process.execPath, [fileURLToPath(new URL('../fixtures/execution-process-worker.js', import.meta.url)), 'crash-after', f.path, op.id, f.clock.now(), 'send-crash'], { encoding: 'utf8', windowsHide: true });
        assert.equal(p.status, 41, p.stderr);
        assert.equal(f.adapter.calls(), before + 1);
        f.clock.advance(31000);
        f.operations.recover();
        assert.equal(f.operations.get(op.id).status, 'UNKNOWN');
        assert.equal(f.budget.balance(f.account.id).held, 180);
        assert.throws(() => f.operations.authorizeRetry(op.id, 'blind-retry'), /must be reconciled/);
        await assert.rejects(f.operations.dispatch(op.id, payload, 'blind-send'));
        const result = await f.operations.reconcile(op.id, 'reconcile');
        assert.equal(result.status, query ? 'SUCCEEDED' : 'MANUAL_REVIEW');
        assert.equal(f.adapter.calls(), before + 1);
        if (query) {
            assert.equal(f.budget.balance(f.account.id).spent, 130);
            assert.equal(f.budget.unresolved().length, 0);
        }
        else {
            assert.equal(f.budget.unresolved()[0]?.actualCost, null);
            assert.equal(f.budget.balance(f.account.id).held, 180);
            assert.equal(f.gate.submit(a.id, 'Unknown result', 'unknown-completion').status, 'MANUAL_REVIEW_REQUIRED');
        }
    });
test('30 files D: correct v3 fake execution produces 30 settled invocations, artifacts and validated coverage', async (t) => {
    const f = executionFixture(t, { model: true, files: 30 }), v2 = activate(f, f.version, 'v2'), old = await f.agent.begin(v2.task.id, 'old');
    await f.agent.isolate(old, 'isolate');
    const v3 = activate(f, v2.version, 'v3'), a = await f.agent.begin(v3.task.id, 'begin'), result = await f.agent.execute(a, { model: true, pricingId: f.price.id }, 'recover');
    assert.equal(result.status, 'ACCEPTED');
    assert.equal(f.core.getTask(v3.task.id).status, 'COMPLETED');
    assert.equal(f.core.getTask(v2.task.id).status, 'CANCELLED');
    assert.equal(f.operations.list(a.id).filter(o => o.operationType === 'MODEL_INVOCATION' && o.status === 'SUCCEEDED').length, 30);
    const records = f.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === a.id));
    assert.equal(records.filter(e => e.evidenceType === 'FILE_ARTIFACT').length, 30);
    for (const e of records)
        assert.equal(f.evidence.verify(e.id).valid, true);
    const manifest = records.find(e => e.evidenceType === 'FILE_MANIFEST');
    assert.ok(manifest);
    const body = f.evidence.inspect(manifest).content as {
        counts: unknown;
        inputs: unknown[];
        outputs: unknown[];
    };
    assert.deepEqual(body.counts, { files: 30, segments: 160, fragments: 759 });
    assert.equal(body.inputs.length, 30);
    assert.equal(body.outputs.length, 30);
    assert.equal(f.budget.balance(f.account.id).spent, 3900);
    assert.equal(f.budget.balance(f.account.id).held, 0);
    assert.equal(f.budget.ledger().filter(l => l.kind === 'SETTLE').length, 30);
});
test('30 files E: local-only contract with zero model invocations accepts 30 real stored output files', async (t) => {
    const f = executionFixture(t, { model: false, files: 30 }), a = await f.agent.begin(f.task.id, 'begin');
    assert.equal((await f.agent.execute(a, { model: false }, 'local')).status, 'ACCEPTED');
    assert.equal(f.operations.list(a.id).filter(o => o.operationType === 'MODEL_INVOCATION').length, 0);
    assert.equal(f.operations.list(a.id).filter(o => o.operationType === 'FILE_PROCESSING' && o.status === 'SUCCEEDED').length, 30);
    assert.equal(f.budget.ledger().length, 0);
});
