import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, migrate, SqliteAgentStore, SqliteExecutionStore, ExecutionKernel, EvidenceService, LocalEvidenceFiles, AttemptService, BudgetService, ExecutionGate, AgentRegistry, AgentOrchestrator, LocalWorkspaces, DeepSeekHarnessAdapter, StdioJsonRpcPeer, runtime } from '../../src/index.js';
const [path, sessionId, attemptId, projectId, stamp, priceId, prompt] = process.argv.slice(2);
if (!path || !sessionId || !attemptId || !projectId || !stamp || !priceId || !prompt)
    throw Error('Missing crash worker arguments');
const db = openDatabase(path, 5000);
migrate(db);
const clock = { ...runtime, now: () => stamp }, kernel = new ExecutionKernel(new SqliteExecutionStore(db), clock), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(`${path}.evidence`)), attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts), store = new SqliteAgentStore(db), directory = dirname(path);
const peer = new StdioJsonRpcPeer({ executable: process.execPath, args: [fileURLToPath(new URL('./fake-acp-peer.js', import.meta.url)), JSON.stringify({ mode: 'response-lost', stateFile: join(directory, 'fake-state.json') })], cwd: directory }), adapter = new DeepSeekHarnessAdapter(peer, clock, 1500), registry = new AgentRegistry(store, clock);
await registry.registerAdapter(adapter);
const workspaces = new LocalWorkspaces();
workspaces.register('one', join(directory, 'workspace one'), [projectId]);
const orchestrator = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces, { isolate: async () => ({ confirmed: false, method: 'none', detail: 'Not verified' }) });
await orchestrator.resumeSession(sessionId, projectId);
const running = orchestrator.dispatch(attemptId, sessionId, prompt, 'crash-dispatch', { pricingId: priceId, estimate: { inputTokens: 120, outputTokens: 30, cachedTokens: 0 } });
peer.onNotification((method, params) => {
    if (method === 'session/update' && typeof params === 'object' && params !== null && 'update' in params && typeof params.update === 'object' && params.update !== null && 'sessionUpdate' in params.update && params.update.sessionUpdate === 'tool_call')
        process.exit(61);
});
await running;
throw Error('Crash point was not reached');
