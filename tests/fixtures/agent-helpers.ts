import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { AgentRegistry, AgentOrchestrator, SqliteAgentStore, LocalWorkspaces, DeepSeekHarnessAdapter, StdioJsonRpcPeer, ConsumerRegistry, EventEngine, SqliteEventStore, agentObservationConsumer, taskDependencyReadiness, type AgentProfile, type ExecutionContract, type AgentSession, type TaskAttempt } from '../../src/index.js';
import { executionFixture, planSnapshot, type ExecutionFixture } from './execution-helpers.js';
export interface AgentFixture extends ExecutionFixture {
    agentStore: SqliteAgentStore;
    registry: AgentRegistry;
    dsh: DeepSeekHarnessAdapter;
    peer: StdioJsonRpcPeer;
    orchestrator: AgentOrchestrator;
    workspaces: LocalWorkspaces;
    profile: AgentProfile;
    engine: EventEngine;
    root: string;
    otherRoot: string;
}
export async function agentFixture(t: TestContext, options: {
    mode?: string;
    delayMs?: number;
    requestMs?: number;
    cancelMs?: number;
    noClose?: boolean;
    noResume?: boolean;
    isolation?: boolean;
    roleContext?: boolean;
} = {}): Promise<AgentFixture> {
    const f = executionFixture(t), root = join(f.directory, 'workspace one'), otherRoot = join(f.directory, 'workspace two');
    mkdirSync(root);
    mkdirSync(otherRoot);
    writeFileSync(join(f.directory, 'outside.json'), '{}');
    const c: ExecutionContract = { expectedOperationTypes: ['AGENT_DISPATCH', 'AGENT_CANCEL'], requiredOperationTypes: ['AGENT_DISPATCH'], minimumSuccessfulOperations: { AGENT_DISPATCH: 1 }, maximumOperationCount: 2, requiredEvidenceTypes: ['FILE_ARTIFACT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: 1, completionConditions: { requireTests: false, requireInputOutputMapping: true, requireSettledCosts: true }, inputManifest: f.task.spec.executionContract!.inputManifest! };
    const snapshot = planSnapshot(c);
    snapshot.tasks[0]!.requiredChecks = [];
    const version = f.core.createVersion(f.plan.id, f.version.id, snapshot, 'agent-version');
    f.core.approveVersion(version.id, 1, version.contentHash, 'owner', 'agent-approve');
    f.core.activateVersion(version.id, f.version.id, 'agent-active');
    f.core.refreshReadiness(version.id, 'agent-ready');
    const task = f.core.tasks(version.id)[0]!;
    const peer = new StdioJsonRpcPeer({ executable: process.execPath, args: [fileURLToPath(new URL('./fake-acp-peer.js', import.meta.url)), JSON.stringify({ mode: options.mode ?? 'normal', roleContext: options.roleContext ?? false, delayMs: options.delayMs ?? 20, noClose: options.noClose ?? false, noResume: options.noResume ?? false, stateFile: join(f.directory, 'fake-state.json') })], cwd: f.directory });
    const dsh = new DeepSeekHarnessAdapter(peer, f.clock, 1500), agentStore = new SqliteAgentStore(f.db), registry = new AgentRegistry(agentStore, f.clock);
    await registry.registerAdapter(dsh);
    t.after(() => dsh.dispose());
    const profile = registry.registerProfile({ agentId: 'builder', agentName: 'Protocol test Builder', adapterType: dsh.id, contractVersion: '1', runtimeProfile: 'builder-deepseek', defaultModel: 'fake/model', agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission', 'event_streaming'], permissionScope: { projectIds: [f.project.id], workspaceAliases: ['one', 'two'], allowPathDisclosure: true, readArtifacts: true }, concurrencyLimit: 4, timeoutPolicy: { requestMs: options.requestMs ?? 1500, cancelMs: options.cancelMs ?? 40 }, enabled: true }, 'agent-profile');
    const workspaces = new LocalWorkspaces();
    workspaces.register('one', root, [f.project.id]);
    workspaces.register('two', otherRoot, [f.project.id]);
    const orchestrator = new AgentOrchestrator(agentStore, registry, f.kernel, f.evidence, f.attempts, f.budget, f.gate, workspaces, { isolate: async () => ({ confirmed: options.isolation ?? false, method: 'FAKE_WORKSPACE_QUARANTINE', detail: 'Test authority confirms outputs confined to old fake workspace; no real OS isolation claim' }) });
    t.after(() => orchestrator.dispose());
    const consumers = new ConsumerRegistry();
    consumers.register(agentObservationConsumer);
    consumers.register(taskDependencyReadiness);
    const engine = new EventEngine(new SqliteEventStore(f.db), consumers, f.clock, () => 0.5, 32, () => { orchestrator.recover(); });
    engine.register();
    return { ...f, task, version, agentStore, registry, dsh, peer, orchestrator, workspaces, profile, engine, root, otherRoot };
}
export async function startAgent(f: AgentFixture, key = 'agent', alias = 'one'): Promise<{
    session: AgentSession;
    attempt: TaskAttempt;
    prompt: string;
}> {
    const session = await f.orchestrator.createSession(f.project.id, f.profile.id, alias, `${key}/session`);
    const a = f.attempts.create(f.task.id, 'builder', `${key}/attempt`);
    const input = f.task.spec.executionContract!.inputManifest![0]!;
    return { session, attempt: a, prompt: JSON.stringify({ inputId: input.id, inputHash: input.contentHash }) };
}
export function drainAgents(f: AgentFixture) {
    let ticks = 0;
    while (f.engine.tick('agent-test-worker') > 0)
        if (++ticks > 100)
            throw Error('Event cycle');
    return f.orchestrator.pump();
}
