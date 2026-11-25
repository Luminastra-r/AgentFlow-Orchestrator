import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executionFixture } from '../fixtures/execution-helpers.js';
import type { ExecutionFixture } from '../fixtures/execution-helpers.js';
import type { TaskAttempt } from '../../src/index.js';
export function paid(f: ExecutionFixture, a: TaskAttempt, key: string) { return f.operations.prepare({ attemptId: a.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: key, payload: { inputId: 'file-0', inputHash: 'a'.repeat(64) }, paid: true, pricingSnapshotId: f.price.id }, `${key}/prepare`); }
const estimate = { inputTokens: 120, outputTokens: 30, cachedTokens: 0 };
function child(args: string[]): Promise<{
    code: number | null;
    out: string;
}> { return new Promise((resolve, reject) => { const p = spawn(process.execPath, [fileURLToPath(new URL('../fixtures/execution-process-worker.js', import.meta.url)), ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); let out = ''; let err = ''; p.stdout.on('data', c => { out += String(c); }); p.stderr.on('data', c => { err += String(c); }); p.on('error', reject); p.on('exit', code => code === 0 ? resolve({ code, out }) : reject(Error(`${code}: ${err}`))); }); }
test('two independent processes cannot reserve beyond shared project budget', async (t) => {
    const f = executionFixture(t, { model: true, files: 2, limit: 200 }), a = await f.agent.begin(f.task.id, 'begin'), one = paid(f, a, 'one'), two = paid(f, a, 'two');
    const results = await Promise.all([child(['reserve', f.path, one.id, f.clock.now(), 'reserve-one']), child(['reserve', f.path, two.id, f.clock.now(), 'reserve-two'])]);
    const decisions = results.map(r => JSON.parse(r.out) as {
        allowed: boolean;
    });
    assert.equal(decisions.filter(d => d.allowed).length, 1);
    assert.equal(f.budget.balance(f.account.id).held, 180);
    assert.equal(f.budget.balance(f.account.id).available, 20);
    assert.equal(f.budget.ledger().filter(l => l.kind === 'RESERVE').length, 1);
});
test('all six budget scopes constrain one operation atomically with parent accounting', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin');
    const scopes = [['PLAN_VERSION', f.version.id], ['TASK', f.task.id], ['ATTEMPT', a.id], ['ROLE', 'builder'], ['MODEL', `${f.adapter.provider}/fake-model`]] as const;
    for (const [scope, scopeId] of scopes)
        f.budget.createAccount({ projectId: f.project.id, scope, scopeId, parentId: f.account.id, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: scope === 'TASK' ? 150 : 1000, reservationLimit: 1000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, scope);
    const op = paid(f, a, 'paid');
    assert.equal(f.budget.reserve(op.id, estimate, 'reserve').allowed, false);
    assert.equal(f.budget.balance(f.account.id).held, 0);
    assert.equal(f.budget.ledger().length, 0);
});
test('reservation limit caps total outstanding holds and warning is durable', async (t) => {
    const f = executionFixture(t, { model: true, files: 2, limit: 200 }), a = await f.agent.begin(f.task.id, 'begin'), op = paid(f, a, 'paid');
    assert.equal(f.budget.reserve(op.id, estimate, 'reserve').allowed, true);
    assert.equal(f.budget.reserve(op.id, estimate, 'reserve-again').allowed, true);
    assert.equal(f.budget.ledger().length, 1);
    assert.ok(f.core.events(f.task.id).some(e => e.eventType === 'budget.warning'));
    const other = paid(f, a, 'other');
    assert.equal(f.budget.reserve(other.id, estimate, 'other-reserve').allowed, false);
});
test('UNKNOWN result retains reservation with null actual cost and blocks new paid work', async (t) => {
    const f = executionFixture(t, { model: true, files: 2 }), a = await f.agent.begin(f.task.id, 'begin'), op = paid(f, a, 'paid');
    f.budget.reserve(op.id, estimate, 'reserve');
    f.adapter.scenario = 'ACCEPTED_RESPONSE_LOST';
    assert.equal((await f.operations.dispatch(op.id, { inputId: 'file-0', inputHash: 'a'.repeat(64) }, 'send')).status, 'UNKNOWN');
    const r = f.budget.unresolved()[0];
    assert.equal(r?.status, 'UNKNOWN');
    assert.equal(r?.actualCost, null);
    assert.equal(f.budget.balance(f.account.id).held, 180);
    assert.equal(f.budget.ledger().at(-1)?.actualCost, null);
    assert.equal(f.budget.reserve(paid(f, a, 'other').id, estimate, 'other-reserve').allowed, false);
    await f.operations.reconcile(op.id, 'query');
    assert.equal(f.budget.unresolved().length, 0);
    assert.equal(f.budget.balance(f.account.id).spent, 130);
});
test('unknown billing after successful result remains held until provider usage arrives', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin'), op = paid(f, a, 'paid');
    f.budget.reserve(op.id, estimate, 'reserve');
    f.adapter.scenario = 'COST_UNKNOWN';
    assert.equal((await f.operations.dispatch(op.id, { inputId: 'file-0', inputHash: 'a'.repeat(64) }, 'send')).status, 'SUCCEEDED');
    await assert.rejects(f.operations.reconcileCost(op.id, 'not-yet'), /not confirmed usage/);
    assert.equal(f.budget.unresolved()[0]?.actualCost, null);
    f.adapter.publishUsage(op.idempotencyKey, { inputTokens: 100, outputTokens: 20, cachedTokens: 10 });
    await f.operations.reconcileCost(op.id, 'billing');
    assert.equal(f.budget.balance(f.account.id).spent, 130);
    assert.equal(f.budget.balance(f.account.id).held, 0);
    await f.operations.reconcileCost(op.id, 'billing-again');
    assert.equal(f.budget.ledger().filter(l => l.kind === 'SETTLE').length, 1);
});
test('actual cost above reservation is recorded and blocks further calls even below project hard limit', async (t) => {
    const f = executionFixture(t, { model: true, files: 2 }), a = await f.agent.begin(f.task.id, 'begin'), op = paid(f, a, 'paid');
    f.budget.reserve(op.id, estimate, 'reserve');
    f.adapter.usage = { inputTokens: 1000, outputTokens: 0, cachedTokens: 0 };
    await f.operations.dispatch(op.id, { inputId: 'file-0', inputHash: 'a'.repeat(64) }, 'send');
    const balance = f.budget.balance(f.account.id);
    assert.equal(balance.spent, 1000);
    assert.equal(balance.available, 99000);
    assert.equal(balance.blocked, true);
    assert.equal(balance.reservationOverruns, 1);
    assert.equal(f.budget.reserve(paid(f, a, 'other').id, estimate, 'other-reserve').allowed, false);
    assert.ok(f.core.events(f.task.id).some(e => e.payload.kind === 'execution' && e.payload.status === 'OVERRUN'));
});
test('immutable pricing snapshot settles at invocation rate after newer pricing is configured', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin'), op = paid(f, a, 'paid');
    f.budget.reserve(op.id, estimate, 'reserve');
    f.budget.createPricing({ provider: f.price.provider, modelId: f.price.modelId, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 20, outputPrice: 40, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: f.clock.now(), pricingVersion: 'v2' }, 'new-price');
    await f.operations.dispatch(op.id, { inputId: 'file-0', inputHash: 'a'.repeat(64) }, 'send');
    assert.equal(f.budget.balance(f.account.id).spent, 130);
    assert.equal(f.budget.ledger().at(-1)?.pricingSnapshotId, f.price.id);
    assert.throws(() => f.db.prepare("UPDATE pricing_snapshots SET data=json_set(data,'$.inputPrice',99) WHERE id=?").run(f.price.id));
    assert.throws(() => f.db.exec('DELETE FROM budget_ledger_entries'));
});
