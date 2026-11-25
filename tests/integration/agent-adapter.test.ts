import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFixture, startAgent, drainAgents } from '../fixtures/agent-helpers.js';
import { AgentRegistry, runtime, DeepSeekHarnessAdapter, StdioJsonRpcPeer, AgentWorker, notificationsFor, type AgentAdapter } from '../../src/index.js';
import { fileURLToPath } from 'node:url';
test('DSH ACP real Adapter code over child-process protocol: session -> task -> events -> files -> Gate', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f);
    assert.equal(session.status, 'OPEN');
    const d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    assert.equal(d.transportStatus, 'SETTLED');
    assert.equal(f.core.getTask(f.task.id).status, 'DISPATCHING');
    assert.equal(f.gate.incidents(attempt.id).length, 0);
    assert.ok(f.core.events(f.task.id).some(e => e.eventType === 'agent.normalized'));
    assert.ok(drainAgents(f) > 0);
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
    assert.equal(f.attempts.get(attempt.id).status, 'SUCCEEDED');
    assert.equal(d.externalTaskId, null);
    const receipts = f.agentStore.atomic(tx => tx.agentList('agent_event_receipts'));
    assert.ok(receipts.every(r => r.processed));
    for (const type of ['AGENT_SESSION_CREATED', 'AGENT_TASK_STARTED', 'AGENT_TASK_ACCEPTED', 'AGENT_TASK_COMPLETED', 'AGENT_USAGE_REPORTED'])
        assert.ok(receipts.some(r => r.observation.eventType === type));
    assert.equal((await f.dsh.getTaskResult(d.id)).usage, null);
    assert.equal(f.budget.ledger().length, 0);
});
test('AgentWorker automatically consumes normalized events and accepts output without a manual pump', async (t) => {
    const f = await agentFixture(t), worker = new AgentWorker(f.engine, f.orchestrator, 'automatic-agent-worker', notificationsFor(f.db), 60000);
    t.after(() => worker.stop());
    worker.start();
    const { session, attempt, prompt } = await startAgent(f);
    await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    const end = Date.now() + 2000;
    while (f.core.getTask(f.task.id).status !== 'COMPLETED' && Date.now() < end)
        await new Promise(r => setTimeout(r, 5));
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
    assert.equal(worker.lastError, null);
    worker.stop();
    await worker.stopped;
});
test('large result remains available through Adapter/Evidence while Core stores a marked excerpt', async (t) => {
    const f = await agentFixture(t, { mode: 'large-result' }), { session, attempt, prompt } = await startAgent(f), d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    assert.ok(((await f.dsh.getTaskResult(d.id)).content?.length ?? 0) > 4000);
    assert.equal(d.result?.contentTruncated, true);
    assert.ok((d.result?.content?.length ?? 0) <= 3500);
    assert.ok(d.result?.rawEvidenceIds.length);
    drainAgents(f);
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
});
test('duplicate session create and duplicate dispatch key do not resubmit remote prompt', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f);
    assert.equal((await f.orchestrator.createSession(f.project.id, f.profile.id, 'one', 'agent/session')).id, session.id);
    const d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    await assert.rejects(f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch'), /not open/);
    drainAgents(f);
    assert.equal(f.core.events(f.task.id).filter(e => e.eventType === 'task.completed').length, 1);
    assert.equal(f.orchestrator.getDispatch(d.id).id, d.id);
});
for (const mode of ['no-evidence', 'bad-hash', 'outside-artifact'])
    test(`${mode}: Agent completion cannot substitute valid filesystem evidence`, async (t) => {
        const f = await agentFixture(t, { mode }), { session, attempt, prompt } = await startAgent(f);
        await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
        drainAgents(f);
        assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
        assert.ok(f.gate.incidents(attempt.id).length);
        assert.equal(f.attempts.get(attempt.id).status, 'RUNNING');
    });
test('JSON-RPC prompt rejection is FAILED execution, not completed business Task', async (t) => {
    const f = await agentFixture(t, { mode: 'failure' }), { session, attempt, prompt } = await startAgent(f);
    const d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    drainAgents(f);
    assert.equal(d.result?.status, 'FAILED');
    assert.equal(f.orchestrator.operations.get(d.binding.operationId).status, 'FAILED');
    assert.equal(f.attempts.get(attempt.id).status, 'FAILED');
    assert.equal(f.core.getTask(f.task.id).status, 'BLOCKED');
});
for (const mode of ['response-lost', 'submission-timeout', 'disconnect'])
    test(`${mode}: UNKNOWN retained and no blind non-idempotent replay`, async (t) => {
        const f = await agentFixture(t, { mode, requestMs: 150 }), { session, attempt, prompt } = await startAgent(f);
        const d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
        assert.equal(f.orchestrator.operations.get(d.binding.operationId).status, 'UNKNOWN');
        assert.equal((await f.dsh.getTaskResult(d.id)).status, 'UNKNOWN');
        assert.throws(() => f.orchestrator.operations.authorizeRetry(d.binding.operationId, 'unsafe'), /must be reconciled/);
        assert.equal((await f.orchestrator.reconcile(d.id, 'query')).result, null);
        await assert.rejects(f.orchestrator.resumeSession(session.id, f.project.id), /unresolved prompt/);
    });
test('session lifecycle and reconnection use standard resume without history replay', async (t) => {
    const f = await agentFixture(t), session = await f.orchestrator.createSession(f.project.id, f.profile.id, 'one', 'session');
    assert.equal((await f.dsh.getSessionStatus(session.externalSessionId!)).status, 'OPEN');
    f.dsh.dispose();
    const peer = new StdioJsonRpcPeer({ executable: process.execPath, args: [fileURLToPath(new URL('../fixtures/fake-acp-peer.js', import.meta.url)), JSON.stringify({ stateFile: `${f.directory}/fake-state.json` })], cwd: f.directory });
    const dsh = new DeepSeekHarnessAdapter(peer, f.clock, 1500);
    t.after(() => dsh.dispose());
    const registry = new AgentRegistry(f.agentStore, f.clock);
    await registry.registerAdapter(dsh);
    const { AgentOrchestrator } = await import('../../src/index.js');
    const orchestrator = new AgentOrchestrator(f.agentStore, registry, f.kernel, f.evidence, f.attempts, f.budget, f.gate, f.workspaces, { isolate: async () => ({ confirmed: false, method: 'none', detail: 'not implemented' }) });
    t.after(() => orchestrator.dispose());
    const resumed = await orchestrator.resumeSession(session.id, f.project.id);
    assert.equal(resumed.status, 'OPEN');
    assert.equal(resumed.connectionEpoch, 2);
    assert.equal((await orchestrator.closeSession(resumed.id, f.project.id)).status, 'CLOSED');
    assert.equal((await dsh.getSession(resumed.externalSessionId!)).status, 'CLOSED');
});
test('successful close disposes active scope but persisted conversation can be resumed without a new prompt', async (t) => {
    const f = await agentFixture(t), s = await f.orchestrator.createSession(f.project.id, f.profile.id, 'one', 'session');
    assert.equal((await f.orchestrator.closeSession(s.id, f.project.id)).status, 'CLOSED');
    const resumed = await f.orchestrator.resumeSession(s.id, f.project.id);
    assert.equal(resumed.status, 'OPEN');
    assert.equal(resumed.externalSessionId, s.externalSessionId);
    assert.equal(resumed.connectionEpoch, 2);
    assert.equal(f.operations.list().length, 0);
    assert.equal(f.agentStore.atomic(tx => tx.agentList('agent_dispatches').length), 0);
});
test('capability discovery exposes documented limitations without upgrading Fake to runtime-verified', async (t) => {
    const f = await agentFixture(t);
    const capabilities = f.dsh.describeCapabilities();
    assert.equal(capabilities.find(c => c.name === 'agent_preset_selection')?.support, 'UNSUPPORTED');
    assert.equal(capabilities.find(c => c.name === 'usage_reporting')?.support, 'UNSUPPORTED');
    assert.equal(capabilities.find(c => c.name === 'task_status_query')?.support, 'PARTIAL');
    assert.ok(capabilities.every(c => !c.runtimeVerified));
    const registry = new AgentRegistry(f.agentStore, f.clock);
    const stub: AgentAdapter = new Proxy(f.dsh, { get: (target, key) => key === 'id' ? 'bad' : key === 'initialize' ? async () => [] : Reflect.get(target, key) });
    await assert.rejects(registry.registerAdapter(stub), /omitted mandatory/);
    const invalid: AgentAdapter = new Proxy(f.dsh, { get: (target, key) => key === 'id' ? 'bad-version' : key === 'initialize' ? async () => capabilities.map(c => ({ ...c, version: '2' })) : Reflect.get(target, key) });
    await assert.rejects(registry.registerAdapter(invalid), /schema version/);
});
test('unauthorized project/session, unapproved cwd disclosure and unsupported preset/model are rejected', async (t) => {
    const f = await agentFixture(t), session = await f.orchestrator.createSession(f.project.id, f.profile.id, 'one', 'session');
    assert.throws(() => f.orchestrator.session(session.id, runtime.id()), /another project/);
    await assert.rejects(f.orchestrator.createSession(f.project.id, f.profile.id, 'not-approved', 'unapproved'), /not authorized/);
    const preset = { ...f.profile, agentPreset: 'missing-preset' };
    await assert.rejects(f.dsh.createSession({ cwd: f.root, profile: preset }), /no agent preset selector/);
    const model = { ...f.profile, defaultModel: 'unknown/model' };
    await assert.rejects(f.dsh.createSession({ cwd: f.root, profile: model }), /not advertised/);
});
test('raw events and normalized records redact API keys and authorization headers', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f);
    await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    drainAgents(f);
    const serialized = f.agentStore.atomic(tx => JSON.stringify(tx.agentList('agent_event_receipts')));
    assert.doesNotMatch(serialized, /secret-provider-key|hidden-value/);
    for (const e of f.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attempt.id)))
        assert.doesNotMatch(JSON.stringify(f.evidence.inspect(e).content), /secret-provider-key|hidden-value/);
});
for (const mode of ['duplicate', 'out-of-order', 'invalid-payload'])
    test(`${mode}: local receive identity, ordering diagnostics and at-most-once completion effects`, async (t) => {
        const f = await agentFixture(t, { mode }), { session, attempt, prompt } = await startAgent(f);
        await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
        const records = f.agentStore.atomic(tx => tx.agentList('agent_event_receipts'));
        const first = records[0]!;
        assert.equal(f.orchestrator.capture(first.observation, f.evidence.inspect(f.store.atomic(tx => tx.get('evidence_records', first.rawEvidenceId))).content).id, first.id);
        assert.ok(records.every(r => r.observation.nativeEventId === null && r.observation.nativeSequence === null));
        if (mode !== 'duplicate')
            assert.ok(records.some(r => r.observation.ordering === 'OUT_OF_ORDER'));
        drainAgents(f);
        drainAgents(f);
        assert.equal(f.core.events(f.task.id).filter(e => e.eventType === 'task.completed').length, 1);
    });
