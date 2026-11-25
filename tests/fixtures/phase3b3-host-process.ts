// Separate host process. It composes the real runtime over an existing SQLite
// project, runs the continuation Worker, and exits. Recovery is proven by
// running this file twice against the same database, never by re-instantiating
// objects in one process.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { Core } from '../../src/application/core.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { AttemptService } from '../../src/application/execution/attempts.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { ExecutionGate } from '../../src/application/execution/gate.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { AgentOrchestrator } from '../../src/application/agents/orchestrator.js';
import { AgentWorkspaceWriterFence } from '../../src/application/agents/writer-fence.js';
import { LocalWorkspaces } from '../../src/infrastructure/adapters/local-workspaces.js';
import { DeepSeekHarnessAdapter } from '../../src/infrastructure/adapters/deepseek-harness/adapter.js';
import { StdioJsonRpcPeer } from '../../src/infrastructure/adapters/deepseek-harness/stdio-peer.js';
import { ModelRegistry } from '../../src/application/model-registry.js';
import { HttpModelProvider } from '../../src/infrastructure/adapters/model-provider.js';
import { composeRuntimeHost } from '../../src/application/runtime-host.js';
import type { Runtime } from '../../src/ports/unit-of-work.js';

interface HostConfig {
  dbPath: string; directory: string; evidenceRoot: string; workspaceRoot: string; projectId: string; planId: string; workspaceAlias: string; profileId: string;
  roles: Record<'pm' | 'planner' | 'builder' | 'reviewer', string>; budgets: Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  worktrees: { repositoryRoot: string; root: string; baseCommit: string; expectedPathsByTask: Record<string, string[]> };
  integration: { root: string; branch: string; check: { executable: string; args: string[]; timeoutMs: number } } | null;
  repair: { maxRepairsPerTask: number; maxRepairsPerRun: number; maxAttemptsPerTask: number; perTask?: Record<string, number> };
  maxConcurrentTasks: number;
  peer: { delayMs: number; modesByTask: Record<string, string>; artifactNameByTask: Record<string, string>; stateFile: string };
  reviewModeByTask: Record<string, string>;
  humanDecisions?: { taskKey: string; decision: 'AUTHORIZE_REPAIR' | 'REQUEST_REPLAN' | 'REJECTED' | 'ACKNOWLEDGED'; additionalRepairs?: number; actor: string; note: string }[];
  stopWhen: { minHumanActions?: number; anyUnknownOperation?: boolean; completedCount?: number; blockedCount?: number; minElapsedMs?: number; deferredCount?: number; formalStatus?: string };
  timeoutMs: number; resultPath: string;
  clockStart?: string; formal?: { contract: unknown; coverage: unknown; policy: unknown } | null; costScheduling?: Record<string, unknown> | null;
}
const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as HostConfig;
class ProcessClock implements Runtime {
  private value = config.clockStart ? Date.parse(config.clockStart) : Date.parse(runtime.now());
  now = (): string => new Date(this.value).toISOString();
  id = runtime.id; hash = runtime.hash;
}
const hostRuntime = new ProcessClock();
const db = openDatabase(config.dbPath, 20000); migrate(db, acceptanceMigrations);
const core = new Core(new SqliteUnitOfWork(db), runtime), kernel = new ExecutionKernel(new SqliteExecutionStore(db), hostRuntime);
const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(config.evidenceRoot));
const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts);
const plan = core.getPlan(config.planId), tasks = plan.activeVersionId ? core.tasks(plan.activeVersionId) : [];
const keyByTaskId = new Map(tasks.map(task => [task.id, task.spec.key]));
const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, hostRuntime);
const peer = new StdioJsonRpcPeer({ executable: process.execPath, args: [fileURLToPath(new URL('./phase3b1-final-peer.js', import.meta.url)), JSON.stringify({ roleContext: true, writeContextFile: false, noClose: false, delayMs: config.peer.delayMs, modesByTask: config.peer.modesByTask, artifactNameByTask: config.peer.artifactNameByTask, stateFile: config.peer.stateFile })], cwd: config.directory });
const adapter = new DeepSeekHarnessAdapter(peer, hostRuntime, 2000);
await registry.registerAdapter(adapter);
const workspaces = new LocalWorkspaces(); workspaces.register(config.workspaceAlias, config.workspaceRoot, [config.projectId]);
const agents = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces, { isolate: async () => ({ confirmed: false, method: 'NONE', detail: 'No real OS claim' }) });
agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));
const reviewCounts = new Map<string, number>();
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw), system = JSON.parse(body.messages[0].content), role = system.role_instructions.role_id as string;
  const taskId = String(system.approved_task_constraints?.task_id ?? ''), key = keyByTaskId.get(taskId) ?? '';
  const data = JSON.parse(body.messages[1].content).data_only as { source_type: string; content?: { evidence?: { evidenceType?: string; id?: string }; content?: { parent_result_set_id?: string | null; snapshot_digest?: string } } }[];
  const sets = data.filter(item => item.source_type === 'EVIDENCE' && item.content?.evidence?.evidenceType === 'ROLE_RESULT_SET');
  const mode = config.reviewModeByTask[key] ?? 'changes_once';
  const round = role === 'reviewer' ? (reviewCounts.get(key) ?? 0) + 1 : 0;
  if (role === 'reviewer') reviewCounts.set(key, round);
  const set = round === 1 ? sets.find(item => item.content?.content?.parent_result_set_id === null) ?? sets[0] : sets.find(item => item.content?.content?.parent_result_set_id !== null) ?? sets.at(-1);
  const requestChanges = role === 'reviewer' && (mode === 'always_changes' || (mode === 'changes_once' && round === 1));
  const text = role === 'reviewer' ? JSON.stringify({ verdict: requestChanges ? 'REQUEST_CHANGES' : 'PASS', findings: requestChanges ? ['Repair required'] : [], result_set_id: set?.content?.evidence?.id, snapshot_digest: set?.content?.content?.snapshot_digest }) : JSON.stringify({ advice: 'Within approved task only' });
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ id: `call-${runtime.id()}`, model: 'fake/model', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } } }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const address = server.address(); if (!address || typeof address === 'string') throw Error('No port');
const models = new ModelRegistry([{ model_profile_id: 'fake', provider_id: 'provider', display_name: 'Fake', model_alias: 'fake', provider_model_id: 'fake/model', api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, pricing_profile_id: 'autonomy-price', enabled: true, quality_rank: 0, timeout_policy: { max_ms: 3000 }, retry_policy: { max_attempts: 1 } }], (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({ role_id, model_profile_id: 'fake', policy: 'FIXED_MODEL' as const, fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } })));
const provider = new HttpModelProvider({ id: 'provider', kind: 'compatible', protocol: 'chat-completions', base_url: `http://127.0.0.1:${address.port}/v1`, secret_ref: 'fake', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, allow_loopback_http: true }, () => 'fake');
const host = composeRuntimeHost({
  db, projectId: config.projectId, runtimeProfileId: 'b3-recovery-host', runtime: hostRuntime, evidenceRoot: config.evidenceRoot, authorizedRoots: [config.directory],
  modelRegistry: models, providers: [provider], scope: 'FAKE_HOST', mode: 'AGENT_EXECUTION',
  ...(config.formal && config.integration ? { fakeAcceptance: { workspaceRoot: config.integration.root } } : {}),
  adopt: { core, kernel, evidence, attempts, budget, executionGate: gate, agentRegistry: registry, agentOrchestrator: agents },
  agentRuntime: { adapter, acpClient: peer, workspaces, isolation: { isolate: async () => ({ confirmed: false, method: 'NONE', detail: 'No real OS proof' }) } },
  autoContinuation: {
    projectId: config.projectId, planId: config.planId, workspaceAlias: config.workspaceAlias, scanMs: 50, maxConcurrentTasks: config.maxConcurrentTasks, repair: config.repair,
    ...(config.costScheduling ? { costScheduling: config.costScheduling as never } : {}),
    roles: { pm: { contractId: config.roles.pm, budgetAccountId: config.budgets.pm }, planner: { contractId: config.roles.planner, budgetAccountId: config.budgets.planner }, builder: { contractId: config.roles.builder, budgetAccountId: config.budgets.builder }, reviewer: { contractId: config.roles.reviewer, budgetAccountId: config.budgets.reviewer } },
    worktrees: config.worktrees, ...(config.integration ? { integration: config.integration } : {}),
  },
});
const continuation = host.autoContinuation!;
const contextBase = { context_type: 'PROJECT' as const, project_id: config.projectId, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const) {
  host.contextSources.publishApproved({ ...contextBase, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);
}
const started = Date.now();
// A trusted operator reply can be applied by this process; it is never issued by
// a role invocation.
for (const decision of config.humanDecisions ?? []) {
  const open = continuation.coordination.humanActionViews().find(view => view.status === 'OPEN' && keyByTaskId.get(view.request.taskId ?? '') === decision.taskKey);
  if (!open) continue;
  continuation.coordination.resolveHumanAction(open.request.requestId, { decision: decision.decision, actor: decision.actor, ...(decision.additionalRepairs !== undefined ? { additionalRepairs: decision.additionalRepairs } : {}), note: decision.note }, `b3/human/${open.request.requestId}`);
}
continuation.start();
const stop = () => {
  const current = core.tasks(plan.activeVersionId!) as readonly { id: string; status: string }[];
  const statuses = current.map(task => ({ key: keyByTaskId.get(task.id)!, status: task.status }));
  const operations = kernel.store.atomic(tx => tx.list('external_operations'));
  const views = continuation.coordination.humanActionViews();
  const when = config.stopWhen;
  if (when.minElapsedMs && Date.now() - started < when.minElapsedMs) return false;
  if (when.minHumanActions !== undefined && views.length < when.minHumanActions) return false;
  if (when.anyUnknownOperation && !operations.some(operation => ['UNKNOWN', 'MANUAL_REVIEW'].includes(operation.status))) return false;
  if (when.completedCount !== undefined && statuses.filter(task => task.status === 'COMPLETED').length < when.completedCount) return false;
  if (when.blockedCount !== undefined && statuses.filter(task => ['BLOCKED', 'FAILED'].includes(task.status)).length < when.blockedCount) return false;
  if (when.deferredCount !== undefined && (continuation.status().cost?.deferredTaskIds.length ?? 0) < when.deferredCount) return false;
  if (when.formalStatus !== undefined && continuation.integration?.status().formalStatus !== when.formalStatus) return false;
  return when.minHumanActions !== undefined || when.anyUnknownOperation !== undefined || when.completedCount !== undefined || when.blockedCount !== undefined || when.deferredCount !== undefined || when.formalStatus !== undefined;
};
while (!stop() && Date.now() - started < config.timeoutMs) await new Promise(resolve => setTimeout(resolve, 50));
const statuses = (core.tasks(plan.activeVersionId!) as readonly { id: string; status: string; acceptanceId: string | null; reason: string | null }[]).map(task => ({ key: keyByTaskId.get(task.id)!, status: task.status, accepted: !!task.acceptanceId, reason: task.reason }));
const runStatus = continuation.status();
const integrationStatus = continuation.integration?.status() ?? null;
const operations = kernel.store.atomic(tx => tx.list('external_operations'));
const attemptsAll = kernel.store.atomic(tx => tx.list('task_attempts'));
const views = continuation.coordination.humanActionViews();
const costReport = continuation.costReport({
  projectId: config.projectId, planId: config.planId,
  delivery: integrationStatus ? { integration: integrationStatus.state, formalStatus: integrationStatus.formalStatus, projectStatus: integrationStatus.formalStatus } : null,
  recovery: { attempts: 1, successes: 1 },
});
const result = {
  pid: process.pid, runStatus, integration: integrationStatus, cost: runStatus.cost, costReport,
  tasks: statuses, decisions: continuation.coordination.decisions(config.projectId).map(decision => ({ type: decision.decisionType, taskId: decision.affectedTaskIds[0], trigger: decision.triggerEventId })),
  humanActions: views.map(view => ({ requestId: view.request.requestId, taskKey: keyByTaskId.get(view.request.taskId ?? '') ?? null, status: view.status, decision: view.resolution?.decision ?? null, additionalRepairs: view.resolution?.additionalRepairs ?? 0 })),
  operations: operations.map(operation => ({ type: operation.operationType, status: operation.status, dispatchCount: operation.dispatchCount, attemptId: operation.attemptId })),
  attempts: attemptsAll.map(attempt => ({ taskKey: keyByTaskId.get(attempt.taskId) ?? null, status: attempt.status, generation: attempt.executionGeneration })),
  ledger: budget.ledger().length, evidence: kernel.store.atomic(tx => tx.list('evidence_records').length), elapsedMs: Date.now() - started,
  view: continuation.coordination.view(),
  dispatchCounts: kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.operationType === 'AGENT_DISPATCH').map(operation => ({ attemptId: operation.attemptId, status: operation.status, dispatchCount: operation.dispatchCount }))),
  fences: (db.prepare('SELECT identity,state FROM workspace_fences').all() as { identity: string; state: string }[]),
};
writeFileSync(config.resultPath, JSON.stringify(result, null, 2));
try { continuation.stop(); await host.shutdown(); } catch { /* the run facts are already written */ }
agents.dispose(); adapter.dispose();
server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
db.close();
process.exit(0);
