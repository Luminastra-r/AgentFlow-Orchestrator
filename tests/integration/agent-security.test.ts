import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { agentFixture, startAgent, drainAgents } from '../fixtures/agent-helpers.js';
import { AgentRegistry, ProfileConfigSchema, LocalWorkspaces, StdioJsonRpcPeer, DeepSeekHarnessAdapter, Core, SqliteUnitOfWork, SqliteAgentStore, openDatabase, migrations, migrate, runtime, type AgentAdapter } from '../../src/index.js';
test('contract mismatch and initialization failure never register an adapter', async (t) => {
    const f = await agentFixture(t), registry = new AgentRegistry(f.agentStore, f.clock);
    const badVersion: AgentAdapter = new Proxy(f.dsh, { get: (target, key) => key === 'contractVersion' ? '2' : Reflect.get(target, key) });
    await assert.rejects(registry.registerAdapter(badVersion), /contract version/);
    const failed: AgentAdapter = new Proxy(f.dsh, { get: (target, key) => key === 'id' ? 'failed' : key === 'initialize' ? async () => { throw Error('initialization failed'); } : Reflect.get(target, key) });
    await assert.rejects(registry.registerAdapter(failed), /initialization failed/);
    assert.throws(() => registry.adapter('failed'), /not registered/);
});
test('required unsupported capability and plaintext credentials fail Profile registration', async (t) => {
    const f = await agentFixture(t), base = ProfileConfigSchema.strip().parse(f.profile);
    assert.throws(() => f.registry.registerProfile({ ...base, agentId: 'billing', requiredCapabilities: ['usage_reporting'] }, 'billing'), /capability unavailable/);
    const withSecret = { ...base, agentId: 'secret', apiKey: 'plaintext' };
    assert.throws(() => f.registry.registerProfile(withSecret, 'secret'));
    const hidden = f.registry.registerProfile({ ...base, agentId: 'private', permissionScope: { ...base.permissionScope, allowPathDisclosure: false } }, 'private');
    await assert.rejects(f.orchestrator.createSession(f.project.id, hidden.id, 'one', 'hidden'), /cwd disclosure/);
});
test('Profile concurrency and process parameter validation fail before unsafe launch', async (t) => {
    const f = await agentFixture(t), base = ProfileConfigSchema.strip().parse(f.profile), p = f.registry.registerProfile({ ...base, agentId: 'single', concurrencyLimit: 1 }, 'single');
    await f.orchestrator.createSession(f.project.id, p.id, 'one', 'one');
    await assert.rejects(f.orchestrator.createSession(f.project.id, p.id, 'two', 'two'), /concurrency/);
    for (const args of [['; injected'], ['a|b'], ['\n'], ['`bad`']])
        assert.throws(() => new StdioJsonRpcPeer({ executable: process.execPath, args, cwd: f.directory }), /Unsafe process parameter/);
    assert.throws(() => new StdioJsonRpcPeer({ executable: 'dsh', args: ['acp'], cwd: f.directory }), /absolute/);
    assert.throws(() => new StdioJsonRpcPeer({ executable: join(f.directory, 'dsh.cmd'), args: [], cwd: f.directory }), /Shell launchers/);
});
test('workspace alias rejects junction, remote URI, path traversal and unauthorized project', async (t) => {
    const f = await agentFixture(t), link = join(f.directory, 'linked');
    symlinkSync(f.root, link, 'junction');
    const workspaces = new LocalWorkspaces();
    assert.throws(() => workspaces.register('link', link, [f.project.id]), /contains a link/);
    assert.throws(() => f.workspaces.authorize(runtime.id(), 'one'), /not authorized/);
    assert.throws(() => f.workspaces.readArtifact(f.project.id, 'one', 'https://example.com/file.json', null), /local file/);
    assert.throws(() => f.workspaces.readArtifact(f.project.id, 'one', new URL('../outside.json', new URL(`file:///${f.root.replace(/\\/g, '/')}/`)).href, null));
});
test('oversized protocol response disconnects and preserves UNKNOWN instead of parsing arbitrary text', async (t) => {
    const f = await agentFixture(t, { mode: 'oversized' }), { session, attempt, prompt } = await startAgent(f), d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    assert.equal(f.orchestrator.operations.get(d.binding.operationId).status, 'UNKNOWN');
    assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
});
test('handshake protocol mismatch rejected; missing optional session support never inferred', async (t) => {
    const f = await agentFixture(t);
    const peer = new StdioJsonRpcPeer({ executable: process.execPath, args: [fileURLToPath(new URL('../fixtures/fake-acp-peer.js', import.meta.url)), JSON.stringify({ badVersion: true })], cwd: f.directory }), adapter = new DeepSeekHarnessAdapter(peer, f.clock, 1500);
    t.after(() => adapter.dispose());
    await assert.rejects(adapter.initialize());
    const limited = await agentFixture(t, { noResume: true, noClose: true });
    assert.equal(limited.dsh.describeCapabilities().find(c => c.name === 'session_resume')?.support, 'UNSUPPORTED');
    const s = await limited.orchestrator.createSession(limited.project.id, limited.profile.id, 'one', 'session');
    await assert.rejects(limited.dsh.resumeSession({ externalSessionId: s.externalSessionId!, cwd: limited.root, profile: limited.profile }), /Capability unavailable/);
    assert.equal((await limited.orchestrator.closeSession(s.id, limited.project.id)).status, 'UNKNOWN');
});
test('stale connection and conflicting receive identity cannot mutate Task or dispatch result', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f);
    await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    const records = f.agentStore.atomic(tx => tx.agentList('agent_event_receipts')), first = records[0]!, before = f.core.getTask(f.task.id);
    assert.throws(() => f.orchestrator.capture({ ...first.observation, payload: { changed: true } }, {}), /different content/);
    const stale = f.orchestrator.capture({ ...first.observation, connectionEpoch: 2, receiveSequence: 1, eventType: 'AGENT_TASK_COMPLETED', payload: { spoof: true } }, {});
    assert.equal(stale.observation.ordering, 'STALE_CONNECTION');
    assert.deepEqual(f.core.getTask(f.task.id), before);
    drainAgents(f);
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
});
test('normalization and Outbox roll back together on database failure and recover with same receive identity', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f);
    await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    const records = f.agentStore.atomic(tx => tx.agentList('agent_event_receipts')), last = records.at(-1)!, before = f.core.events().length;
    const observation = { ...last.observation, receiveSequence: last.observation.receiveSequence + 1, eventType: 'AGENT_TASK_PROGRESS' as const, payload: { sample: true } };
    f.db.exec("CREATE TEMP TRIGGER fail_agent_event BEFORE INSERT ON agent_event_receipts BEGIN SELECT RAISE(ABORT,'injected event failure'); END");
    assert.throws(() => f.orchestrator.capture(observation, { sample: true }), /injected/);
    assert.equal(f.core.events().length, before);
    f.db.exec('DROP TRIGGER fail_agent_event');
    assert.ok(f.orchestrator.capture(observation, { sample: true }).id);
    drainAgents(f);
});
test('migration 004 preserves real 1C rows and all original three checksums', t => {
    const path = join(process.env.TEMP ?? '.', `agentflow-02a-${runtime.id()}.db`), db = openDatabase(path);
    t.after(() => db.close());
    migrate(db, migrations.slice(0, 3));
    const core = new Core(new SqliteUnitOfWork(db), runtime), p = core.createProject({ name: 'old 1C', repositoryPath: 'D:\\old' }, 'project'), events = core.events(), before = db.prepare('SELECT version,checksum FROM schema_migrations').all();
    migrate(db);
    assert.deepEqual(core.events(), events);
    assert.equal(core.getProject(p.id).name, 'old 1C');
    assert.deepEqual(db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=3').all(), before);
    assert.deepEqual(new SqliteAgentStore(db).atomic(tx => tx.agentList('agent_sessions')), []);
});
test('database rejects changing dispatch PlanVersion or generation after submission', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f), d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    assert.throws(() => f.db.prepare("UPDATE agent_dispatches SET data=json_set(data,'$.binding.planVersionId',?) WHERE id=?").run(runtime.id(), d.id), /immutable/);
    assert.throws(() => f.db.prepare("UPDATE agent_dispatches SET data=json_set(data,'$.binding.executionGeneration',99) WHERE id=?").run(d.id), /immutable/);
    const before = f.core.getTask(f.task.id);
    assert.throws(() => f.orchestrator.capture({ ...f.agentStore.atomic(tx => tx.agentList('agent_event_receipts')[0]!.observation), sessionId: runtime.id() }, {}), /session mismatch/);
    assert.deepEqual(f.core.getTask(f.task.id), before);
});
test('actual Core host exit after ACP activity preserves session/mapping/events and unknown reserved cost', async (t) => {
    const f = await agentFixture(t), { session, attempt, prompt } = await startAgent(f);
    f.dsh.dispose();
    const price = f.budget.createPricing({ provider: 'dsh-agent', modelId: 'fake/model', currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: f.clock.now(), pricingVersion: 'crash' }, 'crash-price');
    const p = spawnSync(process.execPath, [fileURLToPath(new URL('../fixtures/agent-process-worker.js', import.meta.url)), f.path, session.id, attempt.id, f.project.id, f.clock.now(), price.id, prompt], { encoding: 'utf8', windowsHide: true });
    assert.equal(p.status, 61, p.stderr);
    const dispatch = f.agentStore.atomic(tx => tx.agentList('agent_dispatches')[0]!);
    assert.equal(dispatch.transportStatus, 'DISPATCHING');
    assert.ok(f.agentStore.atomic(tx => tx.agentList('agent_event_receipts').length) > 0);
    f.clock.advance(5000);
    f.orchestrator.recover();
    assert.equal(f.orchestrator.getDispatch(dispatch.id).transportStatus, 'UNKNOWN');
    assert.equal(f.orchestrator.operations.get(dispatch.binding.operationId).status, 'UNKNOWN');
    assert.equal(f.core.getTask(f.task.id).status, 'BLOCKED');
    assert.equal(f.budget.balance(f.account.id).held, 180);
    assert.equal(f.budget.unresolved()[0]?.actualCost, null);
    assert.throws(() => f.orchestrator.operations.authorizeRetry(dispatch.binding.operationId, 'unsafe-repeat'), /must be reconciled/);
});
test('unadvertised client filesystem and permission requests are denied over actual ACP frames', async (t) => {
    const f = await agentFixture(t, { mode: 'permission', delayMs: 60 }), { session, attempt, prompt } = await startAgent(f), d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
    const result = await f.dsh.getTaskResult(d.id);
    const content = JSON.parse(result.content ?? '{}') as {
        clientPermission: string;
        clientFileRead: string;
    };
    assert.equal(content.clientPermission, 'cancelled');
    assert.equal(content.clientFileRead, 'rejected');
    drainAgents(f);
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
});
for (const [mode, expected] of [['permission-before-tool', 'reject-once'], ['permission-after-tool', 'allow-once']] as const)
    test(`${mode}: permission ordering is fail-closed when tool metadata is not yet observed`, async (t) => {
        const f = await agentFixture(t, { mode, delayMs: 120 });
        f.dsh.setPermissionPolicy(({ toolCallId, observed }) => ({
            tool_call_id: toolCallId,
            tool_name: observed?.title ?? null,
            tool_kind: observed?.title === 'read' ? 'READ_FILE' as const : 'UNKNOWN' as const,
            outcome: observed?.title === 'read' ? 'allow_once' as const : 'reject_once' as const,
            reason: observed?.title === 'read' ? 'Observed read metadata' : 'No observed tool metadata before permission',
            path: null,
            command: null,
            authorization_id: 'phase4b-test-policy',
        }));
        const { session, attempt, prompt } = await startAgent(f), d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, `dispatch-${mode}`);
        const content = JSON.parse((await f.dsh.getTaskResult(d.id)).content ?? '{}') as { orderingPermission: string };
        assert.match(content.orderingPermission, new RegExp(expected));
        const decisions = f.store.atomic(tx => tx.list('evidence_records').filter(e => e.evidenceType === 'AGENT_PERMISSION_DECISION'));
        assert.equal(decisions.length, 1);
        drainAgents(f);
    });
for (const mode of ['bad-terminal', 'bad-error'])
    test(`${mode}: invalid terminal payload cannot become a successful dispatch or business completion`, async (t) => {
        const f = await agentFixture(t, { mode }), { session, attempt, prompt } = await startAgent(f), d = await f.orchestrator.dispatch(attempt.id, session.id, prompt, 'dispatch');
        assert.equal((await f.dsh.getTaskResult(d.id)).status, 'UNKNOWN');
        assert.equal(f.orchestrator.operations.get(d.binding.operationId).status, 'UNKNOWN');
        drainAgents(f);
        assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
    });
