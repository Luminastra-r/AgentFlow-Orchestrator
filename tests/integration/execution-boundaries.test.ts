import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { OperationService, runtime, priceUsage } from '../../src/index.js';
import { executionFixture, planSnapshot } from '../fixtures/execution-helpers.js';
import { complete } from '../fixtures/helpers.js';
test('CLI queries task Attempts, operations, evidence, budgets and exports bounded incident', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin');
    await f.agent.execute(a, { model: true, selfReportOnly: true }, 'self');
    const incident = f.gate.incidents(a.id)[0];
    assert.ok(incident);
    const artifact = f.store.atomic(tx => tx.list('evidence_records')[0]);
    assert.ok(artifact);
    const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../../src/main.js', import.meta.url)), args[0]!, f.path, ...args.slice(1)], { encoding: 'utf8', windowsHide: true });
    const commands = [['task-attempts', f.task.id], ['operations', a.id], ['unknown-operations'], ['evidence', a.id], ['evidence-verify', artifact.id], ['budgets', f.project.id], ['budget-balance', f.account.id], ['budget-ledger', f.project.id], ['unsettled-costs'], ['incidents', a.id], ['incident', incident.id], ['execution-recover']];
    for (const args of commands) {
        const result = run(...args);
        assert.equal(result.status, 0, `${args[0]}: ${result.stderr}`);
        assert.doesNotThrow(() => JSON.parse(result.stdout) as unknown);
    }
    for (const format of ['json', 'markdown']) {
        const target = join(f.directory, `incident.${format}`), result = run('incident-export', incident.id, format, target);
        assert.equal(result.status, 0, result.stderr);
        assert.match(readFileSync(target, 'utf8'), new RegExp(incident.id));
        assert.equal(run('incident-export', incident.id, format, target).status, 1);
    }
    assert.equal(run('incident-export', incident.id, 'html').status, 1);
});
test('late paid response after v2 to v3 transition settles old bill but cannot mutate new Attempt', async (t) => {
    const f = executionFixture(t, { model: true }), old = await f.agent.begin(f.task.id, 'old'), payload = { request: 'old' };
    let release: () => void = () => { };
    const latch = new Promise<void>(resolve => { release = resolve; });
    const operations = new OperationService(f.kernel, f.evidence, f.budget, [{ id: 'paused-fake', provider: f.adapter.provider, capabilities: f.adapter.capabilities,
            submit: async (req) => { const response = f.adapter.submit(req); await latch; return response; }, query: req => f.adapter.query(req), cancel: id => f.adapter.cancel(id) }]);
    const op = operations.prepare({ attemptId: old.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: 'late-paid', payload, paid: true, pricingSnapshotId: f.price.id }, 'prepare');
    f.budget.reserve(op.id, { inputTokens: 120, outputTokens: 30, cachedTokens: 0 }, 'reserve');
    const pending = operations.dispatch(op.id, payload, 'send');
    await f.agent.isolate(old, 'isolate');
    const v2 = f.core.createVersion(f.plan.id, f.version.id, planSnapshot(f.task.spec.executionContract!), 'v2');
    f.core.approveVersion(v2.id, 1, v2.contentHash, 'owner', 'approve');
    f.core.activateVersion(v2.id, f.version.id, 'switch');
    f.core.refreshReadiness(v2.id, 'ready');
    const task = f.core.tasks(v2.id)[0];
    assert.ok(task);
    const next = await f.agent.begin(task.id, 'next'), before = f.core.getTask(task.id);
    release();
    await pending;
    assert.equal(operations.get(op.id).status, 'SUCCEEDED');
    assert.equal(f.budget.balance(f.account.id).spent, 130);
    assert.equal(f.attempts.get(next.id).status, 'RUNNING');
    assert.deepEqual(f.core.getTask(task.id), before);
    assert.equal(f.gate.submit(old.id, 'late success', 'late-gate').status, 'REJECTED');
});
test('reservation failure between ledger and event rolls back hold, operation pointer and receipt', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin');
    const op = f.operations.prepare({ attemptId: a.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: 'atomic', payload: {}, paid: true, pricingSnapshotId: f.price.id }, 'prepare');
    f.db.exec("CREATE TEMP TRIGGER fail_reserve BEFORE INSERT ON budget_ledger_entries BEGIN SELECT RAISE(ABORT,'injected failure'); END");
    assert.throws(() => f.budget.reserve(op.id, { inputTokens: 100, outputTokens: 20, cachedTokens: 10 }, 'reserve'), /injected/);
    assert.equal(f.budget.ledger().length, 0);
    assert.equal(f.budget.balance(f.account.id).held, 0);
    assert.equal(f.operations.get(op.id).reservationId, null);
    f.db.exec('DROP TRIGGER fail_reserve');
    assert.equal(f.budget.reserve(op.id, { inputTokens: 100, outputTokens: 20, cachedTokens: 10 }, 'reserve').allowed, true);
});
test('new invocations reject old/future prices while prepared invocation retains immutable snapshot', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin');
    f.clock.advance(1000);
    const newer = f.budget.createPricing({ provider: f.price.provider, modelId: f.price.modelId, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 3, outputPrice: 4, cachedInputPrice: 1, tokensPerPriceUnit: 1000000, effectiveAt: f.clock.now(), pricingVersion: 'v2' }, 'price2');
    assert.equal(f.budget.pricing(f.price.provider, f.price.modelId).id, newer.id);
    assert.throws(() => f.operations.prepare({ attemptId: a.id, operationType: 'MODEL_INVOCATION', provider: f.adapter.provider, modelId: 'fake-model', idempotencyKey: 'old-price', payload: {}, paid: true, pricingSnapshotId: f.price.id }, 'prepare'), /currently effective/);
    assert.equal(priceUsage(newer, { inputTokens: 1, outputTokens: 0, cachedTokens: 0 }), 1);
    assert.equal(priceUsage(newer, { inputTokens: 1000000, outputTokens: 1000000, cachedTokens: 1000000 }), 5);
});
test('files cannot overwrite UUID or follow leaf junction to unauthorized directory', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), e = f.evidence.recorder('RUNTIME_OBSERVATION', 'test').record({ attemptId: a.id, operationId: null, evidenceType: 'FILE_ARTIFACT', content: {} }, 'artifact');
    assert.throws(() => f.files.put(e.id, Buffer.from('overwrite')), /exist/);
    const outside = join(f.directory, 'outside');
    mkdirSync(outside);
    const id = runtime.id();
    symlinkSync(outside, f.files.path(id), 'junction');
    assert.throws(() => f.files.read(id), /links are forbidden/);
});
test('contract Task cannot bypass durable gate using legacy boolean/acceptance proof', t => {
    const f = executionFixture(t);
    assert.throws(() => complete(f.core, f.task), /Execution evidence gate required/);
    assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
});
test('file tampering immediately before acceptance rejects a completion with otherwise valid operations', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), submit = f.gate.submit.bind(f.gate);
    f.gate.submit = (id, report, key) => { const artifact = f.store.atomic(tx => tx.list('evidence_records').find(e => e.attemptId === id && e.evidenceType === 'FILE_ARTIFACT')); assert.ok(artifact); writeFileSync(f.files.path(artifact.id), 'tampered'); return submit(id, report, key); };
    assert.equal((await f.agent.execute(a, { model: false }, 'execute')).status, 'REJECTED');
    assert.equal(f.core.getTask(f.task.id).status, 'REVIEW');
    assert.ok(f.gate.incidents(a.id)[0]?.failedEvidence.length);
});
test('existing operation from previous Attempt cannot be attached to current Attempt evidence', async (t) => {
    const f = executionFixture(t), old = await f.agent.begin(f.task.id, 'old'), operation = f.operations.list(old.id)[0];
    assert.ok(operation);
    await f.agent.isolate(old, 'isolate');
    const paused = f.core.getTask(f.task.id);
    f.core.transition(paused.id, paused.rowVersion, 'READY', 'Authorized retry', { blockResolved: true, quiescent: true }, 'retry-ready');
    const current = await f.agent.begin(f.task.id, 'current');
    assert.throws(() => f.evidence.recorder('RUNTIME_OBSERVATION', 'runtime').record({ attemptId: current.id, operationId: operation.id, evidenceType: 'FILE_ARTIFACT', content: {} }, 'wrong-owner'), /another Attempt/);
});
