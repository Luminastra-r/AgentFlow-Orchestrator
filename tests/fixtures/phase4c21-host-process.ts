// Separate Node process for Phase 4C-2.1. It composes the real DSH adapter over
// the durable project database, routes the Builder to either a real ModelScope
// Qwen free-tier endpoint or one deterministic loopback fixture, keeps
// PM/Planner/Reviewer on a local gateway, and runs the existing EventEngine
// continuation exactly once.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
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
import { createDshAcpPeer, probeDshVersion, DshRuntimeConfigSchema } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { readDshNativeUsage } from '../../src/infrastructure/adapters/deepseek-harness/native-usage.js';
import { ModelRegistry } from '../../src/application/model-registry.js';
import { HttpModelProvider } from '../../src/infrastructure/adapters/model-provider.js';
import { composeRuntimeHost } from '../../src/application/runtime-host.js';
import { LiveDshAuthorizationSchema } from '../../src/domain/agents/live-execution.js';
import { LOCAL_TEST_CREDENTIAL_ENV, LOCAL_TEST_CREDENTIAL_VALUE } from '../../src/domain/agents/provider-admission.js';
import { writeLocalProviderPatch } from '../../src/application/canary/local-provider.js';
import { writeFreeProviderPatch } from '../../src/application/canary/free-provider.js';
import { ProviderEgressGateway } from '../../src/application/providers/egress-gateway.js';
import type { Runtime } from '../../src/ports/unit-of-work.js';
import { startGatewayProvider } from './phase4c1-model-servers.js';
import { startMathBuilderProvider } from './phase4c21-model-servers.js';

const ConfigSchema = z.strictObject({
  channel: z.enum(['FREE_PROVIDER_TEST', 'LOCAL_PROVIDER_TEST']),
  dbPath: z.string().min(1), directory: z.string().min(1), evidenceRoot: z.string().min(1), workspaceRoot: z.string().min(1),
  projectId: z.uuid(), planId: z.uuid(), workspaceAlias: z.string().min(1),
  roles: z.record(z.string(), z.string()), budgets: z.record(z.string(), z.string()),
  worktrees: z.strictObject({ repositoryRoot: z.string(), root: z.string(), baseCommit: z.string(), expectedPathsByTask: z.record(z.string(), z.array(z.string())) }),
  integration: z.strictObject({ root: z.string(), branch: z.string(), check: z.strictObject({ executable: z.string(), args: z.array(z.string()), timeoutMs: z.number() }) }),
  formal: z.strictObject({ contract: z.json(), coverage: z.json(), policy: z.json() }),
  repair: z.strictObject({ maxRepairsPerTask: z.number(), maxRepairsPerRun: z.number(), maxAttemptsPerTask: z.number() }),
  maxConcurrentTasks: z.number().int().min(1).max(4),
  planning: z.strictObject({ mode: z.enum(['APPROVED_PLAN_REUSE', 'PER_TASK']), replanFromGeneration: z.number().int().min(1).max(10) }).optional(),
  reviewModeByTask: z.record(z.string(), z.string()),
  timeoutMs: z.number().int().positive(), resultPath: z.string().min(1),
  runtime: DshRuntimeConfigSchema,
  freeProvider: z.strictObject({
    patchPath: z.string().min(1), route: z.string().min(1), model: z.string().min(1), baseUrl: z.string().min(1), credentialEnv: z.string().min(1),
    maxProviderRequests: z.number().int().min(1).max(64), concurrencyLimit: z.number().int().min(1).max(3),
    freeTierAttestationReference: z.string().min(1), approvedBy: z.string().min(1), expiresAt: z.string(),
  }).optional(),
  localProvider: z.strictObject({ patchPath: z.string().min(1), maxProviderRequests: z.number().int().min(1).max(64), truncateFirstTurn: z.boolean().default(false) }).optional(),
  egress: z.strictObject({
    provider: z.string().min(1), model: z.string().min(1), upstreamOrigin: z.string().min(1), protocol: z.enum(['openai-completions', 'anthropic-messages']),
    credentialEnv: z.string().min(1), runCredentialEnv: z.string().min(1), patchPath: z.string().min(1), retryMaxAttempts: z.number().int().min(0).max(1),
    allowLoopbackUpstream: z.boolean().default(false),
    limits: z.strictObject({
      maxProviderRequestsPerPrompt: z.number().int().min(1), maxProviderRequestsPerAttempt: z.number().int().min(1), maxProviderRequestsPerTask: z.number().int().min(1),
      maxProviderRequestsPerRun: z.number().int().min(1), maxOutputTokensPerRequest: z.number().int().min(1),
      maxTotalTokensPerTask: z.number().int().min(1).optional(), maxEstimatedCostPerTask: z.number().int().min(0).optional(),
    }),
    pricing: z.strictObject({ inputPrice: z.number().int().min(0), outputPrice: z.number().int().min(0), cachedInputPrice: z.number().int().min(0), unitsPerCurrency: z.number().int().min(1), pricingVersion: z.string().min(1) }),
  }).optional(),
});
type HostConfig = z.infer<typeof ConfigSchema>;

class ProcessClock implements Runtime {
  private value = Date.parse(runtime.now());
  now = (): string => new Date(this.value).toISOString();
  id = runtime.id;
  hash = runtime.hash;
}

const config: HostConfig = ConfigSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as unknown);
const localChannel = config.channel === 'LOCAL_PROVIDER_TEST';
const free = config.freeProvider;
if (localChannel && !config.localProvider)
  throw new Error('LOCAL_PROVIDER_CONFIG_MISSING');
if (!localChannel && !free)
  throw new Error('FREE_PROVIDER_CONFIG_MISSING');
if (free) {
  const value = process.env[free.credentialEnv];
  if (!value)
    throw new Error(`FREE_PROVIDER_CREDENTIAL_MISSING: ${free.credentialEnv}`);
}
const patchPath = localChannel ? config.localProvider!.patchPath : config.egress ? config.egress.patchPath : free!.patchPath;
const runtimeConfig = DshRuntimeConfigSchema.parse({ ...config.runtime, patchPath });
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
const gateway = await startGatewayProvider({ taskKeyByTaskId: Object.fromEntries(keyByTaskId), reviewModeByTask: config.reviewModeByTask });
const store = new SqliteAgentStore(db);
const egress = config.egress;
let egressGateway: ProviderEgressGateway | null = null, egressStarted: Awaited<ReturnType<ProviderEgressGateway['start']>> | null = null;
if (egress) {
  const pricing = budget.createPricing({
    provider: egress.provider, modelId: egress.model, currency: 'USD', unitsPerCurrency: egress.pricing.unitsPerCurrency,
    inputPrice: egress.pricing.inputPrice, outputPrice: egress.pricing.outputPrice, cachedInputPrice: egress.pricing.cachedInputPrice,
    tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(), pricingVersion: egress.pricing.pricingVersion, verification: 'UNVERIFIED', pricingSource: 'FREE_TIER_NO_METERED_PRICE',
  }, 'phase4c22-egress-price');
  egressGateway = new ProviderEgressGateway({
    kernel, evidence, budget,
    sessionBinding: dispatchOperationId => {
      const dispatch = store.atomic(tx => tx.agentList('agent_dispatches').find(item => item.binding.operationId === dispatchOperationId));
      const session = dispatch ? store.atomic(tx => tx.agentGet('agent_sessions', dispatch.sessionId)) : null;
      return { agentSessionId: session?.id ?? null, externalSessionId: session?.externalSessionId ?? null };
    },
  }, {
    projectId: config.projectId, provider: egress.provider, model: egress.model, protocol: egress.protocol, upstreamOrigin: egress.upstreamOrigin,
    allowLoopbackUpstream: egress.allowLoopbackUpstream,
    credentialEnv: egress.credentialEnv, pricingSnapshotId: pricing.id, limits: egress.limits, timeoutMs: 600000,
  });
  egressStarted = await egressGateway.start();
}
const mathBuilder = localChannel ? await startMathBuilderProvider({ truncateFirstTurn: config.localProvider?.truncateFirstTurn ?? false }) : null;
const localProof = mathBuilder
  ? writeLocalProviderPatch({ runtime: DshRuntimeConfigSchema.parse({ ...config.runtime, patchPath }), patchPath, baseUrl: mathBuilder.base_url })
  : null;
const freeProof = free
  ? writeFreeProviderPatch({
    patchPath, route: free.route, model: free.model, baseUrl: free.baseUrl,
    credentialEnv: free.credentialEnv, standingPermissionMode: config.runtime.permissionMode, maxOutputTokens: 1024,
    ...(egress && egressStarted ? {
      overlayBaseUrl: `${egressStarted.base_url}${egressStarted.client_base_path}`, overlayApiKeyEnv: egress.runCredentialEnv,
      overlayRunHeader: egressStarted.run_header, overlayHeaders: { [egressStarted.run_header]: egressStarted.run_token }, retryMaxAttempts: egress.retryMaxAttempts,
    } : {}),
  })
  : null;
const authorization = localProof
  ? LiveDshAuthorizationSchema.parse({
    authorization_id: 'phase4c21-local-task', project_id: config.projectId,
    approved_provider: localProof.provider, approved_model: localProof.model,
    approved_model_value: `["${localProof.provider}","${localProof.model}"]`,
    mode: 'CONTROLLED_WRITE', allowed_tools: ['read', 'edit'], allowed_paths: [config.directory], allowed_commands: [],
    allow_network: false, workspace_alias: config.workspaceAlias, workspace_aliases: ['closure', 'wt-math'],
    max_live_calls: 3, max_estimated_units: 10, external_account_limit_reference: 'LOCAL_LOOPBACK_ONLY',
    approved_by: 'phase4c2.1-local-smoke', expires_at: '2026-12-31T00:00:00.000Z',
    execution_channel: 'LOCAL_PROVIDER_TEST',
    local_provider_test: {
      base_url: localProof.base_url, provider: localProof.provider, model: localProof.model, credential_reference: localProof.credential_reference,
      patch_sha256: localProof.patch_sha256, max_provider_requests_per_prompt: config.localProvider!.maxProviderRequests,
    },
  })
  : LiveDshAuthorizationSchema.parse({
    authorization_id: 'phase4c21-modelscope-task', project_id: config.projectId,
    approved_provider: free!.route, approved_model: free!.model,
    approved_model_value: `["${free!.route}","${free!.model}"]`,
    mode: 'CONTROLLED_WRITE', allowed_tools: ['glob', 'read', 'edit'], allowed_paths: [config.directory], allowed_commands: [],
    allow_network: false, workspace_alias: config.workspaceAlias, workspace_aliases: ['closure', 'wt-math'],
    max_live_calls: 3, max_estimated_units: 10, external_account_limit_reference: 'MODELSCOPE_FREE_TIER_NO_HARD_LIMIT_ATTESTED',
    approved_by: free!.approvedBy, expires_at: free!.expiresAt,
    execution_channel: 'FREE_PROVIDER_TEST',
    free_provider_test: {
      base_url: freeProof!.base_url, provider: freeProof!.provider, model: freeProof!.model, credential_reference: freeProof!.credential_reference,
      patch_sha256: freeProof!.patch_sha256, max_provider_requests_per_prompt: free!.maxProviderRequests,
      concurrency_limit: free!.concurrencyLimit, free_tier_attestation_reference: free!.freeTierAttestationReference,
    },
  });
budget.createPricing({ provider: 'provider', modelId: authorization.approved_model_value, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 1, outputPrice: 1, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(), pricingVersion: 'phase4c21-runtime-price' }, 'phase4c21-runtime-price');
let dshPid = 0;
const peer = await createDshAcpPeer(runtimeConfig, {
  cwd: config.workspaceRoot,
  credential: localChannel
    ? { name: LOCAL_TEST_CREDENTIAL_ENV, value: LOCAL_TEST_CREDENTIAL_VALUE }
    : egressGateway && egress && egressStarted
      ? { name: egress.runCredentialEnv, value: egressGateway.credential }
      : { name: free!.credentialEnv, value: process.env[free!.credentialEnv]! },
  onSpawn: receipt => { dshPid = receipt.pid; },
});
const adapter = new DeepSeekHarnessAdapter(peer, hostRuntime, 300000, 'REAL_DSH');
const registry = new AgentRegistry(store, hostRuntime);
await registry.registerAdapter(adapter);
const workspaces = new LocalWorkspaces();
workspaces.register(config.workspaceAlias, config.workspaceRoot, [config.projectId]);
const isolation = { isolate: async () => ({ confirmed: false, method: 'NO_OS_ISOLATION_VERIFIED', detail: 'Real DSH runs without a verified OS sandbox' }) };
const agents = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces, isolation);
agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));
const models = new ModelRegistry([{
  model_profile_id: 'fake', provider_id: 'provider', display_name: 'Local deterministic PM/Planner/Reviewer', model_alias: 'qwen-local',
  provider_model_id: authorization.approved_model_value,
  api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, pricing_profile_id: 'phase4c21-runtime-price',
  enabled: true, quality_rank: 0, timeout_policy: { max_ms: 300000 }, retry_policy: { max_attempts: 1 },
}], (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({ role_id, model_profile_id: 'fake', policy: 'FIXED_MODEL' as const, fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } })));
const provider = new HttpModelProvider({ id: 'provider', kind: 'compatible', protocol: 'chat-completions', base_url: gateway.base_url, secret_ref: 'fake', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, allow_loopback_http: true }, () => 'fake');
const { version: dshVersion } = await probeDshVersion(runtimeConfig);
const host = composeRuntimeHost({
  db, projectId: config.projectId, runtimeProfileId: 'phase4c21-free-host', runtime: hostRuntime, evidenceRoot: config.evidenceRoot, authorizedRoots: [config.directory],
  modelRegistry: models, providers: [provider], scope: 'CONTROLLED_HOST', mode: 'AGENT_EXECUTION',
  fakeAcceptance: { workspaceRoot: config.integration.root, scope: 'FREE_PROVIDER_TEST' as const },
  adopt: { core, kernel, evidence, attempts, budget, executionGate: gate, agentRegistry: registry, agentOrchestrator: agents },
  agentRuntime: { adapter, acpClient: peer, workspaces, isolation },
  liveExecution: localProof ? { authorization, localProviderProof: localProof } : { authorization, freeProviderProof: freeProof! },
  autoContinuation: {
    projectId: config.projectId, planId: config.planId, workspaceAlias: config.workspaceAlias, scanMs: 100, maxConcurrentTasks: config.maxConcurrentTasks, repair: config.repair,
    tokenBudget: 200000, modelEstimatedCost: 500000, maxOutputTokens: 1024, handoffTtlMs: 120000, timeoutMs: 300000,
    planning: config.planning ?? { mode: 'PER_TASK', replanFromGeneration: 2 },
    roles: {
      pm: { contractId: config.roles.pm!, budgetAccountId: config.budgets.pm! }, planner: { contractId: config.roles.planner!, budgetAccountId: config.budgets.planner! },
      builder: { contractId: config.roles.builder!, budgetAccountId: config.budgets.builder! }, reviewer: { contractId: config.roles.reviewer!, budgetAccountId: config.budgets.reviewer! },
    },
    worktrees: config.worktrees, integration: { ...config.integration, formal: config.formal },
  },
});
const continuation = host.autoContinuation;
if (!continuation)
  throw new Error('CONTINUATION_MISSING');
const contextBase = { context_type: 'PROJECT' as const, project_id: config.projectId, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const)
  host.contextSources.publishApproved({ ...contextBase, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);

const started = Date.now();
continuation.start();
let blockedPolls = 0;
const stop = () => {
  const task = core.tasks(versionId).find(item => item.spec.key === 'math');
  const formal = continuation.integration?.status().formalStatus;
  if (formal === 'READY_FOR_HUMAN_ACCEPTANCE' || formal === 'FAILED') return true;
  if (task && ['BLOCKED', 'FAILED', 'CANCELLED'].includes(task.status)) {
    blockedPolls++;
    if (blockedPolls >= 4 && !continuation.status().running) return true;
  }
  const ops = kernel.store.atomic(tx => tx.list('external_operations'));
  if (ops.some(operation => ['UNKNOWN', 'MANUAL_REVIEW'].includes(operation.status)) && task?.status !== 'RUNNING' && !continuation.status().running) return true;
  return false;
};
while (!stop() && Date.now() - started < config.timeoutMs)
  await new Promise(resolve => setTimeout(resolve, 50));

const statuses = core.tasks(versionId).map(task => ({ key: task.spec.key, status: task.status, accepted: !!task.acceptanceId, reason: task.reason }));
const runStatus = continuation.status(), integrationStatus = continuation.integration?.status() ?? null;
const operations = kernel.store.atomic(tx => tx.list('external_operations')), allAttempts = kernel.store.atomic(tx => tx.list('task_attempts'));
const sessions = store.atomic(tx => tx.agentList('agent_sessions')).map(session => ({ id: session.id, externalSessionId: session.externalSessionId, status: session.status, workspaceAlias: session.workspaceAlias, profileId: session.profileId }));
const dispatches = store.atomic(tx => tx.agentList('agent_dispatches')).map(dispatch => ({ id: dispatch.id, sessionId: dispatch.sessionId, status: dispatch.transportStatus, result: dispatch.result?.status ?? null, summary: dispatch.result?.summary ?? null, operationId: dispatch.binding.operationId, taskId: dispatch.binding.taskId }));
const dshUsage = sessions.filter(session => session.externalSessionId).map(session => ({ workspaceAlias: session.workspaceAlias, externalSessionId: session.externalSessionId, usage: readDshNativeUsage({ dshHome: runtimeConfig.dshHome, sessionId: session.externalSessionId! }) }));
const permissionRecords = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'AGENT_PERMISSION_DECISION')).flatMap(record => {
  const inspected = evidence.inspect(record), parsed = z.object({ decision: z.json(), permission_context: z.json() }).safeParse(inspected.content);
  return inspected.valid && parsed.success ? [{ attemptId: record.attemptId, decision: parsed.data.decision, permission_context: parsed.data.permission_context }] : [];
});
const toolEvents = store.atomic(tx => tx.agentList('agent_event_receipts')).flatMap(receipt => {
  const parsed = z.object({ sessionUpdate: z.string(), toolCallId: z.string().optional(), status: z.string().optional(), title: z.string().optional(), rawInput: z.json().optional() }).passthrough().safeParse(receipt.observation.payload);
  return parsed.success && ['tool_call', 'tool_call_update'].includes(parsed.data.sessionUpdate) ? [{ sequence: receipt.observation.receiveSequence, ...parsed.data }] : [];
});
const artifacts = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'FILE_ARTIFACT').map(record => {
  const inspected = evidence.inspect(record), parsed = z.object({ runtimeSource: z.object({ name: z.string(), observedHash: z.string() }) }).safeParse(inspected.content);
  return { id: record.id, taskId: record.taskId, attemptId: record.attemptId, source: parsed.success ? parsed.data.runtimeSource : null, valid: inspected.valid };
}));
const collectionErrors = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'ARTIFACT_COLLECTION_ERROR').map(record => ({ id: record.id, content: evidence.inspect(record).content })));
const gates = kernel.store.atomic(tx => tx.list('execution_gate_results').map(record => ({ attemptId: record.attemptId, status: record.status, acceptanceId: record.acceptanceId, reasons: record.reasons })));
const worktreeResult = runStatus.worktrees.at(0) ?? null;
let worktreeDiff: { changed: string[]; outside: string[]; patch: string } | null = null;
if (worktreeResult?.path) {
  try {
    const changed = execFileSync('git', ['-C', worktreeResult.path, 'diff', '--name-only', worktreeResult.baseCommit, 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).filter(Boolean);
    const patch = execFileSync('git', ['-C', worktreeResult.path, 'diff', worktreeResult.baseCommit, 'HEAD'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 }).slice(0, 4000);
    worktreeDiff = { changed, outside: changed.filter((path: string) => path !== 'src/math.ts'), patch };
  }
  catch { worktreeDiff = null; }
}
const testReports = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'TEST_REPORT').map(record => ({ id: record.id, valid: evidence.inspect(record).valid, content: evidence.inspect(record).content })));
const egressRecords = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => ['PROVIDER_EGRESS_REQUEST', 'PROVIDER_EGRESS_RESULT'].includes(record.evidenceType)).map(record => {
  const inspected = evidence.inspect(record);
  return { id: record.id, type: record.evidenceType, valid: inspected.valid, content: inspected.content };
}));
const result = {
  pid: process.pid, dshPid, dshVersion, mode: config.channel, hostScope: host.assembly().verification_status,
  runStatus, integration: integrationStatus, formal: continuation.integration?.status().formalStatus ?? 'NONE',
  tasks: statuses, attempts: allAttempts.map(attempt => ({ taskKey: keyByTaskId.get(attempt.taskId) ?? null, status: attempt.status, generation: attempt.executionGeneration })), gates,
  operations: operations.map(operation => ({ id: operation.id, type: operation.operationType, provider: operation.provider, status: operation.status, dispatchCount: operation.dispatchCount, attemptId: operation.attemptId, roleContractId: operation.roleContractId ?? null })),
  dispatches, sessions, dshUsage,
  provider: {
    channel: config.channel, route: authorization.approved_provider, model: authorization.approved_model,
    baseUrl: localProof ? localProof.base_url : freeProof!.base_url, patchSha256: localProof ? localProof.patch_sha256 : freeProof!.patch_sha256,
    concurrencyLimit: free?.concurrencyLimit ?? 1, freeTierAttestation: free?.freeTierAttestationReference ?? null,
    gatewayRequests: gateway.requests.length, providerRequestIdAvailable: false, localBuilderRequests: mathBuilder?.requests ?? [],
  },
  egress: egressGateway?.status ?? null, egressRecords,
  permissions: permissionRecords, toolEvents, artifacts, collectionErrors, testReports,
  worktrees: runStatus.worktrees, worktreeDiff, fenceRows: (db.prepare('SELECT identity,state,owner FROM workspace_fences').all() as { identity: string; state: string; owner: string }[]),
  budgetLedger: budget.ledger().length, humanPrompts: 0, elapsedMs: Date.now() - started,
};
writeFileSync(config.resultPath, JSON.stringify(result, null, 2));
try { continuation.stop(); await host.shutdown(); } catch { /* run facts are already persisted */ }
agents.dispose();
adapter.dispose();
if (egressGateway) await egressGateway.close().catch(() => {});
if (mathBuilder) await mathBuilder.close().catch(() => {});
await gateway.close().catch(() => {});
db.close();
process.exit(0);
