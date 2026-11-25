// Separate Node process for Phase 4C-1. It composes the real DSH adapter over
// the durable project database, starts loopback model servers, runs the
// EventEngine continuation, and exits. Batch C runs this file twice.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { z } from 'zod';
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
import { SessionProcessAdapter } from '../../src/infrastructure/adapters/deepseek-harness/session-process-adapter.js';
import { createDshAcpPeer, probeDshVersion, DshRuntimeConfigSchema } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { readDshNativeUsage } from '../../src/infrastructure/adapters/deepseek-harness/native-usage.js';
import { ModelRegistry } from '../../src/application/model-registry.js';
import { HttpModelProvider } from '../../src/infrastructure/adapters/model-provider.js';
import { composeRuntimeHost } from '../../src/application/runtime-host.js';
import { LiveDshAuthorizationSchema } from '../../src/domain/agents/live-execution.js';
import { LOCAL_TEST_CREDENTIAL_ENV, LOCAL_TEST_CREDENTIAL_VALUE } from '../../src/domain/agents/provider-admission.js';
import { writeLocalProviderPatch } from '../../src/application/canary/local-provider.js';
import type { Runtime } from '../../src/ports/unit-of-work.js';
import { startBuilderProvider, startGatewayProvider, maxConcurrencyByTask } from './phase4c1-model-servers.js';

const ConfigSchema = z.strictObject({
  dbPath: z.string().min(1), directory: z.string().min(1), evidenceRoot: z.string().min(1), workspaceRoot: z.string().min(1),
  projectId: z.uuid(), planId: z.uuid(), workspaceAlias: z.string().min(1), profileId: z.string().min(1),
  roles: z.record(z.string(), z.string()), budgets: z.record(z.string(), z.string()),
  worktrees: z.strictObject({ repositoryRoot: z.string(), root: z.string(), baseCommit: z.string(), expectedPathsByTask: z.record(z.string(), z.array(z.string())) }),
  integration: z.strictObject({ root: z.string(), branch: z.string(), check: z.strictObject({ executable: z.string(), args: z.array(z.string()), timeoutMs: z.number() }) }).nullable(),
  formal: z.strictObject({ contract: z.json(), coverage: z.json(), policy: z.json() }).nullable(),
  repair: z.strictObject({ maxRepairsPerTask: z.number(), maxRepairsPerRun: z.number(), maxAttemptsPerTask: z.number(), perTask: z.record(z.string(), z.number()).optional() }),
  maxConcurrentTasks: z.number().int().min(1).max(4),
  reviewModeByTask: z.record(z.string(), z.string()),
  costScheduling: z.record(z.string(), z.json()).nullable(),
  stopWhen: z.strictObject({
    minHumanActions: z.number().optional(), anyUnknownOperation: z.boolean().optional(), completedCount: z.number().optional(), blockedCount: z.number().optional(),
    deferredCount: z.number().optional(), formalStatus: z.string().optional(), integrationState: z.string().optional(), minElapsedMs: z.number().optional(),
  }),
  timeoutMs: z.number().int().positive(), resultPath: z.string().min(1), clockStart: z.string().optional(),
  runtime: DshRuntimeConfigSchema,
  localProvider: z.strictObject({ patchPath: z.string().min(1), maxProviderRequests: z.number().int().min(1).max(256) }),
  liveAuthorization: z.strictObject({
    authorization_id: z.string().min(1), approved_provider: z.string().min(1), approved_model: z.string().min(1), approved_model_value: z.string().min(1),
    mode: z.enum(['READ_ONLY', 'CONTROLLED_WRITE']), allowed_tools: z.array(z.string()), allowed_paths: z.array(z.string()), allowed_commands: z.array(z.string()),
    allow_network: z.boolean(), workspace_alias: z.string(), workspace_aliases: z.array(z.string()), max_live_calls: z.number().int().positive(),
    max_estimated_units: z.number().int().positive(), external_account_limit_reference: z.string(), approved_by: z.string(), expires_at: z.string(),
  }),
  /** Opt-in: one managed DSH subprocess and one gateway credential per Session. */
  sessionProcess: z.boolean().optional(),
  egress: z.strictObject({
    upstreamOrigin: z.string().min(1), protocol: z.literal('anthropic-messages'), budgetPolicy: z.enum(['MONITOR_ONLY', 'LIMIT_ENFORCED']),
    limits: z.strictObject({
      maxProviderRequestsPerPrompt: z.number().int().min(1), maxProviderRequestsPerAttempt: z.number().int().min(1), maxProviderRequestsPerTask: z.number().int().min(1),
      maxProviderRequestsPerRun: z.number().int().min(1), maxOutputTokensPerRequest: z.number().int().min(1),
    }),
  }).optional(),
});
type HostConfig = z.infer<typeof ConfigSchema>;
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') { server.close(); reject(new Error('EGRESS_PORT')); return; }
    const port = address.port;
    server.close(() => resolve(port));
  });
});

class ProcessClock implements Runtime {
  private value = config.clockStart ? Date.parse(config.clockStart) : Date.parse(runtime.now());
  now = (): string => new Date(this.value).toISOString();
  id = runtime.id;
  hash = runtime.hash;
}

const config: HostConfig = ConfigSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as unknown);
const hostRuntime = new ProcessClock();
const db = openDatabase(config.dbPath, 20000);
migrate(db, acceptanceMigrations);
const core = new Core(new SqliteUnitOfWork(db), runtime);
const kernel = new ExecutionKernel(new SqliteExecutionStore(db), hostRuntime);
const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(config.evidenceRoot));
const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts);
const plan = core.getPlan(config.planId), versionId = plan.activeVersionId;
if (!versionId)
  throw new Error('ACTIVE_VERSION_MISSING');
const tasks = core.tasks(versionId), keyByTaskId = new Map(tasks.map(task => [task.id, task.spec.key]));
const builder = await startBuilderProvider({ taskKeyByTaskId: Object.fromEntries(keyByTaskId), expectedApiKey: LOCAL_TEST_CREDENTIAL_VALUE });
const gateway = await startGatewayProvider({ taskKeyByTaskId: Object.fromEntries(keyByTaskId), reviewModeByTask: config.reviewModeByTask });
const builderOrigin = new URL(builder.base_url).origin;
const runtimeConfig = DshRuntimeConfigSchema.parse({ ...config.runtime, patchPath: config.localProvider.patchPath });
let gatewayPort = 0, credentialToken = '', runToken = '';
if (config.sessionProcess) {
  if (!config.egress) throw new Error('EGRESS_CONFIG_MISSING');
  gatewayPort = await freePort();
  credentialToken = `egress_${randomBytes(24).toString('hex')}`;
  runToken = randomBytes(16).toString('hex');
}
const proof = writeLocalProviderPatch({
  runtime: config.runtime, patchPath: config.localProvider.patchPath, baseUrl: builder.base_url,
  ...(config.sessionProcess ? {
    overlayBaseUrl: `http://127.0.0.1:${gatewayPort}/anthropic`,
  } : {}),
});
const authorization = LiveDshAuthorizationSchema.parse({
  ...config.liveAuthorization, project_id: config.projectId,
  execution_channel: 'LOCAL_PROVIDER_TEST',
  local_provider_test: {
    base_url: proof.base_url, provider: proof.provider, model: proof.model, credential_reference: proof.credential_reference,
    patch_sha256: proof.patch_sha256, max_provider_requests_per_prompt: config.localProvider.maxProviderRequests,
  },
});
const dshPids: number[] = [];
const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, hostRuntime);
let adapter: import('../../src/ports/agent-adapter.js').AgentAdapter;
let acpClient: import('../../src/ports/agent-adapter.js').JsonRpcPeer;
let host: ReturnType<typeof composeRuntimeHost> | undefined;
if (config.sessionProcess) {
  // The host process holds the loopback provider marker; each DSH child receives
  // only its own per-Attempt gateway credential under the same variable name.
  process.env[LOCAL_TEST_CREDENTIAL_ENV] = LOCAL_TEST_CREDENTIAL_VALUE;
  const pool = new SessionProcessAdapter(input => createDshAcpPeer(runtimeConfig, {
    cwd: input.cwd,
    credential: input.credential ?? { name: LOCAL_TEST_CREDENTIAL_ENV, value: credentialToken },
    onSpawn: receipt => { dshPids.push(receipt.pid); },
  }), hostRuntime, 30000, {
    credentialFor: scope => ({ name: LOCAL_TEST_CREDENTIAL_ENV, value: host!.egress!.issueCredential(scope).token }),
    onSessionClosed: (_external, scope) => { if (scope) host!.egress!.revokeAttempt(scope.attemptId); },
  }, 'REAL_DSH', { name: LOCAL_TEST_CREDENTIAL_ENV, value: credentialToken });
  adapter = pool;
  await registry.registerAdapter(pool);
  acpClient = pool.transportBinding();
}
else {
  const peer = await createDshAcpPeer(runtimeConfig, {
    cwd: config.workspaceRoot,
    credential: { name: LOCAL_TEST_CREDENTIAL_ENV, value: LOCAL_TEST_CREDENTIAL_VALUE },
    onSpawn: receipt => { dshPids.push(receipt.pid); },
  });
  adapter = new DeepSeekHarnessAdapter(peer, hostRuntime, 30000, 'REAL_DSH');
  await registry.registerAdapter(adapter);
  acpClient = peer;
}
const workspaces = new LocalWorkspaces();
workspaces.register(config.workspaceAlias, config.workspaceRoot, [config.projectId]);
const agents = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces, { isolate: async () => ({ confirmed: false, method: 'NO_OS_ISOLATION_VERIFIED', detail: 'Real DSH runs without a verified OS sandbox' }) });
agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));
const models = new ModelRegistry([{
  model_profile_id: 'fake', provider_id: 'provider', display_name: 'Gateway fixture', model_alias: 'deepseek-flash', provider_model_id: config.liveAuthorization.approved_model_value,
  api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, pricing_profile_id: 'autonomy-price',
  enabled: true, quality_rank: 0, timeout_policy: { max_ms: 5000 }, retry_policy: { max_attempts: 1 },
}], (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({ role_id, model_profile_id: 'fake', policy: 'FIXED_MODEL' as const, fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } })));
const provider = new HttpModelProvider({ id: 'provider', kind: 'compatible', protocol: 'chat-completions', base_url: gateway.base_url, secret_ref: 'fake', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, allow_loopback_http: true }, () => 'fake');
const egressPricing = config.sessionProcess ? budget.createPricing({
  provider: 'deepseek-official', modelId: 'deepseek-flash', currency: 'USD', unitsPerCurrency: 1000000,
  inputPrice: 1, outputPrice: 1, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(),
  pricingVersion: 'phase4c3b-local-egress', verification: 'UNVERIFIED', pricingSource: 'LOCAL_DETERMINISTIC_FIXTURE',
}, 'phase4c3b-egress-price') : null;
const { version: dshVersion } = await probeDshVersion(runtimeConfig);
host = composeRuntimeHost({
  db, projectId: config.projectId, runtimeProfileId: 'phase4c1-local-host', runtime: hostRuntime, evidenceRoot: config.evidenceRoot, authorizedRoots: [config.directory],
  modelRegistry: models, providers: [provider], scope: 'CONTROLLED_HOST', mode: 'AGENT_EXECUTION',
  ...(config.formal && config.integration ? { fakeAcceptance: { workspaceRoot: config.integration.root, scope: 'LOCAL_PROVIDER_TEST' as const } } : {}),
  adopt: { core, kernel, evidence, attempts, budget, executionGate: gate, agentRegistry: registry, agentOrchestrator: agents },
  agentRuntime: { adapter, acpClient, workspaces, isolation: { isolate: async () => ({ confirmed: false, method: 'NO_OS_ISOLATION_VERIFIED', detail: 'Real DSH runs without a verified OS sandbox' }) } },
  liveExecution: { authorization, localProviderProof: proof },
  ...(config.sessionProcess && config.egress ? {
    egress: {
      provider: 'deepseek-official', model: 'deepseek-flash', protocol: config.egress.protocol, upstreamOrigin: builderOrigin,
      allowLoopbackUpstream: true, credentialEnv: LOCAL_TEST_CREDENTIAL_ENV, pricingSnapshotId: egressPricing!.id,
      limits: config.egress.limits, budgetPolicy: config.egress.budgetPolicy, listenPort: gatewayPort, credentialToken, runToken, requireRunHeader: false,
    },
  } : {}),
  autoContinuation: {
    projectId: config.projectId, planId: config.planId, workspaceAlias: config.workspaceAlias, scanMs: 50, maxConcurrentTasks: config.maxConcurrentTasks, repair: config.repair,
    ...(config.costScheduling ? { costScheduling: config.costScheduling as never } : {}),
    roles: {
      pm: { contractId: config.roles.pm!, budgetAccountId: config.budgets.pm! }, planner: { contractId: config.roles.planner!, budgetAccountId: config.budgets.planner! },
      builder: { contractId: config.roles.builder!, budgetAccountId: config.budgets.builder! }, reviewer: { contractId: config.roles.reviewer!, budgetAccountId: config.budgets.reviewer! },
    },
    worktrees: config.worktrees, ...(config.integration ? { integration: { ...config.integration, ...(config.formal ? { formal: config.formal } : {}) } } : {}),
  },
});
if (config.sessionProcess) {
  if (!host.egress) throw new Error('HOST_EGRESS_MISSING');
  const started = await host.egress.start();
  if (started.base_url !== `http://127.0.0.1:${gatewayPort}`) throw new Error('EGRESS_PORT_MISMATCH');
}
const continuation = host.autoContinuation;
if (!continuation)
  throw new Error('CONTINUATION_MISSING');
const contextBase = { context_type: 'PROJECT' as const, project_id: config.projectId, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const)
  host.contextSources.publishApproved({ ...contextBase, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);
const started = Date.now();
continuation.start();
const stop = () => {
  const current = core.tasks(versionId) as readonly { id: string; status: string }[], statuses = current.map(task => ({ key: keyByTaskId.get(task.id)!, status: task.status }));
  const operations = kernel.store.atomic(tx => tx.list('external_operations')), views = continuation.coordination.humanActionViews(), when = config.stopWhen;
  if (when.minElapsedMs && Date.now() - started < when.minElapsedMs) return false;
  if (when.minHumanActions !== undefined && views.length < when.minHumanActions) return false;
  if (when.anyUnknownOperation && !operations.some(operation => ['UNKNOWN', 'MANUAL_REVIEW'].includes(operation.status))) return false;
  if (when.completedCount !== undefined && statuses.filter(task => task.status === 'COMPLETED').length < when.completedCount) return false;
  if (when.blockedCount !== undefined && statuses.filter(task => ['BLOCKED', 'FAILED'].includes(task.status)).length < when.blockedCount) return false;
  if (when.deferredCount !== undefined && (continuation.status().cost?.deferredTaskIds.length ?? 0) < when.deferredCount) return false;
  if (when.integrationState !== undefined && continuation.integration?.status().state !== when.integrationState) return false;
  if (when.formalStatus !== undefined && continuation.integration?.status().formalStatus !== when.formalStatus) return false;
  return Object.values(when).some(value => value !== undefined);
};
while (!stop() && Date.now() - started < config.timeoutMs)
  await new Promise(resolve => setTimeout(resolve, 50));
const statuses = (core.tasks(versionId) as readonly { id: string; status: string; acceptanceId: string | null; reason: string | null }[]).map(task => ({ key: keyByTaskId.get(task.id)!, status: task.status, accepted: !!task.acceptanceId, reason: task.reason }));
const runStatus = continuation.status(), integrationStatus = continuation.integration?.status() ?? null;
const operations = kernel.store.atomic(tx => tx.list('external_operations')), allAttempts = kernel.store.atomic(tx => tx.list('task_attempts'));
const costReport = continuation.costReport({
  projectId: config.projectId, planId: config.planId,
  delivery: integrationStatus ? { integration: integrationStatus.state, formalStatus: integrationStatus.formalStatus, projectStatus: integrationStatus.formalStatus } : null,
  recovery: { attempts: 1, successes: 1 },
});
const permissionRecords = kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.evidenceType === 'AGENT_PERMISSION_DECISION')).flatMap(e => {
  const inspected = evidence.inspect(e), parsed = z.object({ decision: z.json(), permission_context: z.json() }).safeParse(inspected.content);
  return inspected.valid && parsed.success ? [{ decision: parsed.data.decision, permission_context: parsed.data.permission_context }] : [];
});
const toolReceipts = store.atomic(tx => tx.agentList('agent_event_receipts')).flatMap(receipt => {
  const parsed = z.object({ sessionUpdate: z.string(), toolCallId: z.string().optional(), status: z.string().optional() }).passthrough().safeParse(receipt.observation.payload);
  return parsed.success && ['tool_call', 'tool_call_update'].includes(parsed.data.sessionUpdate) ? [parsed.data] : [];
});
const sessions = store.atomic(tx => tx.agentList('agent_sessions')).map(session => ({ id: session.id, externalSessionId: session.externalSessionId, status: session.status, workspaceAlias: session.workspaceAlias, profileId: session.profileId }));
const dshUsage = sessions.filter(session => session.externalSessionId).map(session => ({ workspaceAlias: session.workspaceAlias, externalSessionId: session.externalSessionId, usage: readDshNativeUsage({ dshHome: runtimeConfig.dshHome, sessionId: session.externalSessionId! }) }));
const builderIntervals = Object.entries(config.worktrees.expectedPathsByTask).map(([taskKey]) => {
  const metrics = builder.requests.filter(request => request.task_key === taskKey).map(request => Date.parse(request.time));
  return { taskKey, requests: metrics.length, start: metrics.length ? new Date(Math.min(...metrics)).toISOString() : null, end: metrics.length ? new Date(Math.max(...metrics)).toISOString() : null };
});
const egressRecords = config.sessionProcess ? kernel.store.atomic(tx => tx.list('evidence_records')
  .filter(record => ['PROVIDER_EGRESS_REQUEST', 'PROVIDER_EGRESS_RESULT'].includes(record.evidenceType))
  .map(record => ({ type: record.evidenceType, valid: evidence.inspect(record).valid, content: evidence.inspect(record).content }))) : [];
const result = {
  pid: process.pid, dshPids, dshVersion, mode: config.sessionProcess ? 'LOCAL_PROVIDER_TEST_SESSION_PROCESS' : 'LOCAL_PROVIDER_TEST',
  runStatus, integration: integrationStatus, cost: runStatus.cost, costReport,
  tasks: statuses, attempts: allAttempts.map(attempt => ({ taskKey: keyByTaskId.get(attempt.taskId) ?? null, status: attempt.status, generation: attempt.executionGeneration })),
  operations: operations.map(operation => ({ type: operation.operationType, status: operation.status, dispatchCount: operation.dispatchCount, attemptId: operation.attemptId })),
  dispatches: store.atomic(tx => tx.agentList('agent_dispatches')).map(dispatch => ({ id: dispatch.id, sessionId: dispatch.sessionId, status: dispatch.transportStatus, result: dispatch.result?.status ?? null, operationId: dispatch.binding.operationId, taskId: dispatch.binding.taskId })),
  sessions, dshUsage,
  provider: { builderBaseUrl: builder.base_url, requestCount: builder.requests.length, requests: builder.requests, maxConcurrency: maxConcurrencyByTask(builder.requests), builderIntervals, gatewayRequests: gateway.requests },
  permissions: permissionRecords, toolEvents: toolReceipts,
  artifacts: kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.evidenceType === 'FILE_ARTIFACT').map(e => ({ id: e.id, taskId: e.taskId, hash: e.contentHash }))),
  worktrees: runStatus.worktrees, fences: (db.prepare('SELECT identity,state FROM workspace_fences').all() as { identity: string; state: string }[]),
  egress: host.egress?.status() ?? null, egressRecords,
  humanPrompts: 0, elapsedMs: Date.now() - started, budgetLedger: budget.ledger().length,
};
writeFileSync(config.resultPath, JSON.stringify(result, null, 2));
try { continuation.stop(); await host.shutdown(); } catch { /* run facts are already persisted */ }
agents.dispose();
adapter.dispose();
await builder.close().catch(() => {});
await gateway.close().catch(() => {});
db.close();
process.exit(0);
