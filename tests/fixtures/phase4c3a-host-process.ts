// Phase 4C-3A host process. One explicit project start drives the real
// ModelScope Builder through the Host-owned egress gateway; PM/Planner are only
// consulted when the approved plan has to be replanned.
import { execFileSync } from 'node:child_process';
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
import { writeFreeProviderPatch } from '../../src/application/canary/free-provider.js';
import type { Runtime } from '../../src/ports/unit-of-work.js';
import { startGatewayProvider } from './phase4c1-model-servers.js';

const ConfigSchema = z.strictObject({
  dbPath: z.string().min(1), directory: z.string().min(1), evidenceRoot: z.string().min(1), workspaceRoot: z.string().min(1),
  projectId: z.uuid(), planId: z.uuid(), workspaceAlias: z.string().min(1),
  roles: z.record(z.string(), z.string()), budgets: z.record(z.string(), z.string()),
  worktrees: z.strictObject({ repositoryRoot: z.string(), root: z.string(), baseCommit: z.string(), expectedPathsByTask: z.record(z.string(), z.array(z.string())) }),
  integration: z.strictObject({ root: z.string(), branch: z.string(), check: z.strictObject({ executable: z.string(), args: z.array(z.string()), timeoutMs: z.number() }) }),
  formal: z.strictObject({ contract: z.json(), coverage: z.json(), policy: z.json() }),
  repair: z.strictObject({ maxRepairsPerTask: z.number(), maxRepairsPerRun: z.number(), maxAttemptsPerTask: z.number() }),
  planning: z.strictObject({ mode: z.enum(['APPROVED_PLAN_REUSE', 'PER_TASK']), replanFromGeneration: z.number().int().min(1).max(10) }),
  maxConcurrentTasks: z.number().int().min(1).max(4),
  workerMode: z.enum(['SINGLE_PEER', 'SESSION_PROCESS']).optional(),
  reviewModeByTask: z.record(z.string(), z.string()),
  timeoutMs: z.number().int().positive(), resultPath: z.string().min(1),
  runtime: DshRuntimeConfigSchema,
  freeProvider: z.strictObject({ patchPath: z.string().min(1), route: z.string().min(1), model: z.string().min(1), baseUrl: z.string().min(1), credentialEnv: z.string().min(1), approvedBy: z.string().min(1), expiresAt: z.string(), freeTierAttestationReference: z.string().min(1) }),
  egress: z.strictObject({
    upstreamOrigin: z.string().min(1), protocol: z.enum(['openai-completions', 'anthropic-messages']),
    budgetPolicy: z.enum(['MONITOR_ONLY', 'LIMIT_ENFORCED']),
    limits: z.strictObject({
      maxProviderRequestsPerPrompt: z.number().int().min(1), maxProviderRequestsPerAttempt: z.number().int().min(1), maxProviderRequestsPerTask: z.number().int().min(1),
      maxProviderRequestsPerRun: z.number().int().min(1), maxOutputTokensPerRequest: z.number().int().min(1),
    }),
    retryMaxAttempts: z.number().int().min(0).max(1),
  }),
});
type HostConfig = z.infer<typeof ConfigSchema>;

class ProcessClock implements Runtime {
  private value = Date.parse(runtime.now());
  now = (): string => new Date(this.value).toISOString();
  id = runtime.id;
  hash = runtime.hash;
}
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

const config: HostConfig = ConfigSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as unknown);
const upstreamCredential = process.env[config.freeProvider.credentialEnv];
if (!upstreamCredential) throw new Error(`FREE_PROVIDER_CREDENTIAL_MISSING: ${config.freeProvider.credentialEnv}`);
const hostRuntime = new ProcessClock();
const db = openDatabase(config.dbPath, 20000);
migrate(db, acceptanceMigrations);
const core = new Core(new SqliteUnitOfWork(db), runtime);
const kernel = new ExecutionKernel(new SqliteExecutionStore(db), hostRuntime);
const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(config.evidenceRoot));
const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts);
const plan = core.getPlan(config.planId), versionId = plan.activeVersionId;
if (!versionId) throw new Error('ACTIVE_VERSION_MISSING');
const tasks = core.tasks(versionId), keyByTaskId = new Map(tasks.map(task => [task.id, task.spec.key]));
const gateway = await startGatewayProvider({ taskKeyByTaskId: Object.fromEntries(keyByTaskId), reviewModeByTask: config.reviewModeByTask });
const port = await freePort();
const credentialToken = `egress_${randomBytes(24).toString('hex')}`, runToken = randomBytes(16).toString('hex');
const patchPath = config.freeProvider.patchPath;
const proof = writeFreeProviderPatch({
  patchPath, route: config.freeProvider.route, model: config.freeProvider.model, baseUrl: config.freeProvider.baseUrl,
  credentialEnv: config.freeProvider.credentialEnv, standingPermissionMode: config.runtime.permissionMode, maxOutputTokens: config.egress.limits.maxOutputTokensPerRequest,
  maxOutputTokensCap: config.egress.limits.maxOutputTokensPerRequest,
  retryMaxAttempts: config.egress.retryMaxAttempts,
  overlayBaseUrl: `http://127.0.0.1:${port}/v1`, overlayApiKeyEnv: 'AGENTFLOW_EGRESS_KEY', overlayRunHeader: 'x-agentflow-egress-run',
  overlayHeaders: { 'x-agentflow-egress-run': runToken },
});
const authorization = LiveDshAuthorizationSchema.parse({
  authorization_id: 'phase4c3a-modelscope-delivery', project_id: config.projectId,
  approved_provider: proof.provider, approved_model: proof.model, approved_model_value: `["${proof.provider}","${proof.model}"]`,
  mode: 'CONTROLLED_WRITE', allowed_tools: ['glob', 'read', 'edit', 'write'], allowed_paths: [config.directory], allowed_commands: [],
  allow_network: false, workspace_alias: config.workspaceAlias, workspace_aliases: ['closure', ...Object.keys(config.worktrees.expectedPathsByTask).map(key => `wt-${key}`)],
  max_live_calls: 40, max_estimated_units: 200, external_account_limit_reference: 'MODELSCOPE_FREE_TIER_NO_HARD_LIMIT_ATTESTED',
  approved_by: config.freeProvider.approvedBy, expires_at: config.freeProvider.expiresAt,
  execution_channel: 'FREE_PROVIDER_TEST',
  free_provider_test: {
    base_url: proof.base_url, provider: proof.provider, model: proof.model, credential_reference: proof.credential_reference,
    patch_sha256: proof.patch_sha256, max_provider_requests_per_prompt: config.egress.limits.maxProviderRequestsPerPrompt,
    concurrency_limit: 1, free_tier_attestation_reference: config.freeProvider.freeTierAttestationReference,
  },
});
const pricing = budget.createPricing({
  provider: config.freeProvider.route, modelId: config.freeProvider.model, currency: 'USD', unitsPerCurrency: 1000000,
  inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(),
  pricingVersion: 'phase4c3a-runtime-free-tier', verification: 'UNVERIFIED', pricingSource: 'FREE_TIER_NO_METERED_PRICE',
}, 'phase4c3a-runtime-price');
// The PM/Planner/Reviewer roles still use the existing ModelGateway, which prices
// the opaque profile model value rather than the raw provider model id.
const gatewayPricing = budget.createPricing({
  provider: 'provider', modelId: authorization.approved_model_value, currency: 'USD', unitsPerCurrency: 1000000,
  inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(),
  pricingVersion: 'phase4c3a-gateway-zero-marginal', verification: 'UNVERIFIED', pricingSource: 'LOCAL_DETERMINISTIC_FIXTURE',
}, 'phase4c3a-gateway-price');
const runtimeConfig = DshRuntimeConfigSchema.parse({ ...config.runtime, patchPath });
let dshPid = 0;
let host: ReturnType<typeof composeRuntimeHost> | undefined;
const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, hostRuntime);
let adapter: import('../../src/ports/agent-adapter.js').AgentAdapter;
let acpClient: import('../../src/ports/agent-adapter.js').JsonRpcPeer;
if (config.workerMode === 'SESSION_PROCESS') {
  const pool = new SessionProcessAdapter(input => createDshAcpPeer(runtimeConfig, {
    cwd: input.cwd,
    credential: input.credential ?? { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken },
    onSpawn: receipt => { dshPid = receipt.pid; },
  }), hostRuntime, 900000, {
    credentialFor: scope => ({ name: 'AGENTFLOW_EGRESS_KEY', value: host!.egress!.issueCredential(scope).token }),
    onSessionClosed: (_external, scope) => { if (scope) host!.egress!.revokeAttempt(scope.attemptId); },
  }, 'REAL_DSH', { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken });
  adapter = pool;
  await registry.registerAdapter(pool);
  acpClient = pool.transportBinding();
}
else {
  const peer = await createDshAcpPeer(runtimeConfig, {
    cwd: config.workspaceRoot,
    credential: { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken },
    onSpawn: receipt => { dshPid = receipt.pid; },
  });
  adapter = new DeepSeekHarnessAdapter(peer, hostRuntime, 900000, 'REAL_DSH');
  await registry.registerAdapter(adapter);
  acpClient = peer;
}
const workspaces = new LocalWorkspaces();
workspaces.register(config.workspaceAlias, config.workspaceRoot, [config.projectId]);
const isolation = { isolate: async () => ({ confirmed: false, method: 'NO_OS_ISOLATION_VERIFIED', detail: 'Real DSH runs without a verified OS sandbox' }) };
const agents = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces, isolation);
agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));
const models = new ModelRegistry([{
  model_profile_id: 'fake', provider_id: 'provider', display_name: 'Local deterministic PM/Planner/Reviewer', model_alias: 'qwen-local',
  provider_model_id: authorization.approved_model_value,
  api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, pricing_profile_id: gatewayPricing.pricingVersion,
  enabled: true, quality_rank: 0, timeout_policy: { max_ms: 300000 }, retry_policy: { max_attempts: 1 },
}], (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({ role_id, model_profile_id: 'fake', policy: 'FIXED_MODEL' as const, fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } })));
const provider = new HttpModelProvider({ id: 'provider', kind: 'compatible', protocol: 'chat-completions', base_url: gateway.base_url, secret_ref: 'fake', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, allow_loopback_http: true }, () => 'fake');
const { version: dshVersion } = await probeDshVersion(runtimeConfig);
host = composeRuntimeHost({
  db, projectId: config.projectId, runtimeProfileId: 'phase4c3a-free-host', runtime: hostRuntime, evidenceRoot: config.evidenceRoot, authorizedRoots: [config.directory],
  modelRegistry: models, providers: [provider], scope: 'CONTROLLED_HOST', mode: 'AGENT_EXECUTION',
  fakeAcceptance: { workspaceRoot: config.integration.root, scope: 'FREE_PROVIDER_TEST' as const },
  adopt: { core, kernel, evidence, attempts, budget, executionGate: gate, agentRegistry: registry, agentOrchestrator: agents },
  agentRuntime: { adapter, acpClient, workspaces, isolation },
  liveExecution: { authorization, freeProviderProof: proof },
  egress: {
    provider: config.freeProvider.route, model: config.freeProvider.model, protocol: config.egress.protocol, upstreamOrigin: config.egress.upstreamOrigin,
    credentialEnv: config.freeProvider.credentialEnv, pricingSnapshotId: pricing.id, limits: config.egress.limits,
    budgetPolicy: config.egress.budgetPolicy, listenPort: port, credentialToken, runToken,
  },
  autoContinuation: {
    projectId: config.projectId, planId: config.planId, workspaceAlias: config.workspaceAlias, scanMs: 100, maxConcurrentTasks: config.maxConcurrentTasks,
    repair: config.repair, planning: config.planning,
    tokenBudget: 1000000, modelEstimatedCost: 500000, maxOutputTokens: 1024, handoffTtlMs: 600000, timeoutMs: 900000,
    roles: {
      pm: { contractId: config.roles.pm!, budgetAccountId: config.budgets.pm! }, planner: { contractId: config.roles.planner!, budgetAccountId: config.budgets.planner! },
      builder: { contractId: config.roles.builder!, budgetAccountId: config.budgets.builder! }, reviewer: { contractId: config.roles.reviewer!, budgetAccountId: config.budgets.reviewer! },
    },
    worktrees: config.worktrees, integration: { ...config.integration, formal: config.formal },
  },
});
if (!host.egress) throw new Error('HOST_EGRESS_MISSING');
const egressStarted = await host.egress.start();
if (egressStarted.base_url !== `http://127.0.0.1:${port}`) throw new Error('EGRESS_PORT_MISMATCH');
const continuation = host.autoContinuation;
if (!continuation) throw new Error('CONTINUATION_MISSING');
const contextBase = { context_type: 'PROJECT' as const, project_id: config.projectId, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const)
  host.contextSources.publishApproved({ ...contextBase, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);

const started = Date.now();
continuation.start();
let idlePolls = 0;
const stop = () => {
  const current = core.tasks(versionId);
  const formal = continuation.integration?.status().formalStatus;
  if (formal === 'READY_FOR_HUMAN_ACCEPTANCE' || formal === 'FAILED') return true;
  const running = continuation.status().running;
  if (!running) idlePolls++;
  if (!running && idlePolls >= 6 && current.some(task => ['BLOCKED', 'FAILED', 'CANCELLED'].includes(task.status))
    && !current.some(task => ['DISPATCHING', 'RUNNING', 'REVIEW'].includes(task.status))) return true;
  const settled = current.every(task => ['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(task.status));
  if (settled && !running && idlePolls >= 6) return true;
  const ops = kernel.store.atomic(tx => tx.list('external_operations'));
  if (ops.some(operation => ['UNKNOWN', 'MANUAL_REVIEW'].includes(operation.status)) && !running && idlePolls >= 3) return true;
  return false;
};
while (!stop() && Date.now() - started < config.timeoutMs)
  await new Promise(resolve => setTimeout(resolve, 100));

const statuses = core.tasks(versionId).map(task => ({ key: task.spec.key, status: task.status, accepted: !!task.acceptanceId, reason: task.reason }));
const runStatus = continuation.status(), integrationStatus = continuation.integration?.status() ?? null;
const operations = kernel.store.atomic(tx => tx.list('external_operations')), allAttempts = kernel.store.atomic(tx => tx.list('task_attempts'));
const sessions = store.atomic(tx => tx.agentList('agent_sessions')).map(session => ({ id: session.id, externalSessionId: session.externalSessionId, status: session.status, workspaceAlias: session.workspaceAlias }));
const dshUsage = sessions.filter(session => session.externalSessionId).map(session => ({ workspaceAlias: session.workspaceAlias, externalSessionId: session.externalSessionId, usage: readDshNativeUsage({ dshHome: runtimeConfig.dshHome, sessionId: session.externalSessionId! }) }));
const egressRecords = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => ['PROVIDER_EGRESS_REQUEST', 'PROVIDER_EGRESS_RESULT'].includes(record.evidenceType)).map(record => {
  const inspected = evidence.inspect(record);
  return { id: record.id, type: record.evidenceType, valid: inspected.valid, content: inspected.content };
}));
const permissions = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'AGENT_PERMISSION_DECISION')).flatMap(record => {
  const inspected = evidence.inspect(record), parsed = z.object({ decision: z.json(), permission_context: z.json() }).safeParse(inspected.content);
  return inspected.valid && parsed.success ? [{ decision: parsed.data.decision, permission_context: parsed.data.permission_context }] : [];
});
const toolEvents = store.atomic(tx => tx.agentList('agent_event_receipts')).flatMap(receipt => {
  const parsed = z.object({ sessionUpdate: z.string(), title: z.string().optional(), status: z.string().optional(), rawInput: z.json().optional() }).passthrough().safeParse(receipt.observation.payload);
  return parsed.success && ['tool_call', 'tool_call_update'].includes(parsed.data.sessionUpdate) ? [{ title: parsed.data.title ?? null, status: parsed.data.status ?? null, rawInput: structuredClone(parsed.data.rawInput ?? null) }] : [];
});
const artifacts = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'FILE_ARTIFACT').map(record => {
  const inspected = evidence.inspect(record), parsed = z.object({ runtimeSource: z.object({ name: z.string(), observedHash: z.string() }) }).safeParse(inspected.content);
  return { id: record.id, taskId: record.taskId, source: parsed.success ? parsed.data.runtimeSource : null, valid: inspected.valid };
}));
const collectionErrors = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'ARTIFACT_COLLECTION_ERROR').map(record => evidence.inspect(record).content));
const gates = kernel.store.atomic(tx => tx.list('execution_gate_results').map(record => ({ attemptId: record.attemptId, status: record.status, acceptanceId: record.acceptanceId, reasons: record.reasons })));
const testReports = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'TEST_REPORT').map(record => {
  const inspected = evidence.inspect(record);
  return { id: record.id, valid: inspected.valid, content: inspected.content };
}));
const planReuse = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'PLAN_REUSE_DIRECTIVE').map(record => evidence.inspect(record).content));
const worktreeDiffs = runStatus.worktrees.map(binding => {
  try {
    const changed = execFileSync('git', ['-C', binding.path, 'diff', '--name-only', binding.baseCommit, binding.commit ?? 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).filter(Boolean);
    return { taskKey: binding.taskKey, changed, outside: changed.filter(path => !config.worktrees.expectedPathsByTask[binding.taskKey]?.includes(path)) };
  }
  catch { return { taskKey: binding.taskKey, changed: [] as string[], outside: [] as string[] }; }
});
const integrationFiles = integrationStatus ? execFileSync('git', ['-C', integrationStatus.integrationRoot, 'ls-files', 'src'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).filter(Boolean) : [];
const result = {
  pid: process.pid, dshPid, dshVersion, mode: 'FREE_PROVIDER_TEST', hostScope: host.assembly().verification_status,
  runStatus, integration: integrationStatus, formal: continuation.integration?.status().formalStatus ?? 'NONE',
  tasks: statuses, attempts: allAttempts.map(attempt => ({ taskKey: keyByTaskId.get(attempt.taskId) ?? null, status: attempt.status, generation: attempt.executionGeneration })), gates,
  operations: operations.map(operation => ({ id: operation.id, type: operation.operationType, provider: operation.provider, status: operation.status, attemptId: operation.attemptId })),
  sessions, dshUsage, egress: host.egress.status(), egressRecords, permissions, toolEvents, artifacts, collectionErrors, testReports, planReuse,
  provider: { route: proof.provider, model: proof.model, baseUrl: proof.base_url, patchSha256: proof.patch_sha256, freeTierAttestation: config.freeProvider.freeTierAttestationReference, gatewayFixtureRequests: gateway.requests.length },
  worktreeDiffs, integrationFiles,
  fenceRows: (db.prepare('SELECT identity,state,owner FROM workspace_fences').all() as { identity: string; state: string; owner: string }[]),
  budgetLedger: budget.ledger().length, elapsedMs: Date.now() - started,
};
writeFileSync(config.resultPath, JSON.stringify(result, null, 2));
try { continuation.stop(); await host.shutdown(); } catch { /* run facts are already persisted */ }
agents.dispose();
adapter.dispose();
await gateway.close().catch(() => {});
db.close();
process.exit(0);
