import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFixture, startAgent, drainAgents, type AgentFixture } from '../fixtures/agent-helpers.js';
import { planSnapshot } from '../fixtures/execution-helpers.js';
async function waitDispatch(f: AgentFixture) {
    const end = Date.now() + 2000;
    while (Date.now() < end) {
        const d = f.agentStore.atomic(tx => tx.agentList('agent_dispatches')[0]);
        if (d && f.agentStore.atomic(tx => tx.agentList('agent_event_receipts').some(r => r.observation.dispatchId === d.id && r.observation.eventType === 'AGENT_TASK_STARTED')))
            return d;
        await new Promise(r => setTimeout(r, 5));
    }
    throw Error('No observed fake peer activity');
}
test('cancel notification is confirmed only by cancelled prompt/closed session; old result is retained', async (t) => {
    const f = await agentFixture(t, { delayMs: 1000 }), { session, attempt, prompt } = await startAgent(f), running = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    const d = await waitDispatch(f), cancel = await f.orchestrator.cancel(d.id, 'cancel');
    await running;
    drainAgents(f);
    assert.equal(cancel.status, 'CANCEL_CONFIRMED');
    assert.equal(f.orchestrator.getDispatch(d.id).result?.status, 'CANCELLED');
    assert.equal(f.orchestrator.session(session.id, f.project.id).status, 'CLOSED');
    assert.equal(f.attempts.get(attempt.id).status, 'INTERRUPTED');
    assert.equal(f.core.getTask(f.task.id).status, 'PAUSED');
    assert.equal((await f.orchestrator.cancel(d.id, 'cancel')).id, cancel.id);
});
test('cancel timeout preserves UNKNOWN operation, budget and inability to claim stopped', async (t) => {
    const f = await agentFixture(t, { mode: 'cancel-timeout', delayMs: 1000 }), { session, attempt, prompt } = await startAgent(f);
    const price = f.budget.createPricing({ provider: 'dsh-agent', modelId: 'fake/model', currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: f.clock.now(), pricingVersion: 'agent-test' }, 'agent-price');
    const running = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch', { pricingId: price.id, estimate: { inputTokens: 120, outputTokens: 30, cachedTokens: 0 } }), d = await waitDispatch(f), cancel = await f.orchestrator.cancel(d.id, 'cancel');
    assert.equal(cancel.status, 'CANCEL_UNKNOWN');
    assert.equal(f.orchestrator.operations.get(cancel.operationId).status, 'UNKNOWN');
    assert.equal(f.budget.balance(f.account.id).held, 180);
    assert.equal(f.budget.unresolved()[0]?.actualCost, null);
    await assert.rejects(f.orchestrator.isolate(d.id, 'unproven-isolate'), /independently confirmed/);
    assert.equal(f.core.getTask(f.task.id).quiescent, false);
    await running;
    assert.equal(f.budget.balance(f.account.id).held, 180);
    assert.equal(f.budget.balance(f.account.id).blocked, true);
    drainAgents(f);
    assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
});
test('cancel timeout + independent workspace quarantine + Attempt 2: late Attempt 1 cannot overwrite generation', async (t) => {
    const f = await agentFixture(t, { mode: 'cancel-timeout', delayMs: 400, isolation: true }), { session, attempt, prompt } = await startAgent(f), oldRun = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'old-dispatch');
    const old = await waitDispatch(f);
    assert.equal((await f.orchestrator.cancel(old.id, 'cancel')).status, 'CANCEL_UNKNOWN');
    await f.orchestrator.isolate(old.id, 'isolate');
    await assert.rejects(f.orchestrator.createSession(f.project.id, f.profile.id, 'one', 'same-workspace'), /separate workspace/);
    const paused = f.core.getTask(f.task.id);
    f.core.transition(paused.id, paused.rowVersion, 'READY', 'Authorized recovery into separate workspace', { blockResolved: true, quiescent: true }, 'ready-retry');
    const next = await startAgent(f, 'next', 'two'), nextRun = f.orchestrator.dispatch(next.attempt.id, next.session.id, next.prompt, 'next-dispatch'), before = f.core.getTask(f.task.id);
    await oldRun;
    drainAgents(f);
    assert.deepEqual(f.core.getTask(f.task.id), before);
    assert.equal(f.orchestrator.getDispatch(old.id).result?.status, 'COMPLETION_CLAIM');
    assert.ok(next.attempt.executionGeneration > attempt.executionGeneration);
    await nextRun;
    drainAgents(f);
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
    assert.equal(f.attempts.get(next.attempt.id).status, 'SUCCEEDED');
    const oldEvidence = f.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attempt.id));
    assert.ok(oldEvidence.length);
    assert.ok(oldEvidence.every(e => e.planVersionId === f.version.id));
});
test('cancel races with plan switch: cannot switch before isolation, old v2 result cannot mutate v3', async (t) => {
    const f = await agentFixture(t, { mode: 'cancel-timeout', delayMs: 250, isolation: true }), { session, attempt, prompt } = await startAgent(f), oldRun = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch'), d = await waitDispatch(f);
    const snapshot = planSnapshot(f.task.spec.executionContract!);
    snapshot.tasks[0]!.requiredChecks = [];
    const v3 = f.core.createVersion(f.plan.id, f.version.id, snapshot, 'v3');
    f.core.approveVersion(v3.id, 1, v3.contentHash, 'owner', 'approve-v3');
    await f.orchestrator.cancel(d.id, 'cancel');
    assert.throws(() => f.core.activateVersion(v3.id, f.version.id, 'switch-too-early'));
    await f.orchestrator.isolate(d.id, 'isolate');
    f.core.activateVersion(v3.id, f.version.id, 'switch');
    f.core.refreshReadiness(v3.id, 'ready');
    const before = f.core.tasks(v3.id);
    await oldRun;
    drainAgents(f);
    assert.deepEqual(f.core.tasks(v3.id), before);
    assert.equal(f.attempts.get(attempt.id).status, 'INTERRUPTED');
});
test('completion racing cancellation never becomes CANCEL_CONFIRMED from an end_turn', async (t) => {
    const f = await agentFixture(t, { mode: 'cancel-timeout', delayMs: 60, cancelMs: 200 }), { session, attempt, prompt } = await startAgent(f), run = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch'), d = await waitDispatch(f);
    const cancel = await f.orchestrator.cancel(d.id, 'cancel');
    await run;
    assert.equal(cancel.status, 'CANCEL_FAILED');
    drainAgents(f);
    assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
});
test('late cancelled response reconciles CANCEL_UNKNOWN without resending cancellation', async (t) => {
    const f = await agentFixture(t, { mode: 'cancel-late', delayMs: 1000 }), { session, attempt, prompt } = await startAgent(f), run = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch'), d = await waitDispatch(f), c = await f.orchestrator.cancel(d.id, 'cancel');
    assert.equal(c.status, 'CANCEL_UNKNOWN');
    await run;
    assert.equal((await f.orchestrator.reconcileCancellation(c.id, 'reconcile-cancel')).status, 'CANCEL_CONFIRMED');
    assert.equal(f.attempts.get(attempt.id).status, 'INTERRUPTED');
});
test('unconfirmable cancellation enters manual review; later end_turn proves no cancelled confirmation', async (t) => {
    const f = await agentFixture(t, { mode: 'cancel-unsupported', delayMs: 300 }), { session, attempt, prompt } = await startAgent(f), run = f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch'), d = await waitDispatch(f), c = await f.orchestrator.cancel(d.id, 'cancel');
    assert.equal(c.status, 'CANCEL_UNKNOWN');
    const manual = await f.orchestrator.reconcileCancellation(c.id, 'manual');
    assert.equal(f.orchestrator.operations.get(c.operationId).status, 'MANUAL_REVIEW');
    assert.match(manual.detail, /MANUAL_REVIEW_REQUIRED/);
    await run;
    assert.equal((await f.orchestrator.reconcileCancellation(c.id, 'settled')).status, 'CANCEL_FAILED');
});
