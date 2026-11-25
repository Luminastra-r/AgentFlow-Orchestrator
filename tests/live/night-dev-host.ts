// Phase 4D controlled Night Dev host. It is a long-running composition of the
// existing host, continuation driver, worktrees, egress gateway and formal
// acceptance. The clock is the real system clock; the night window comes from
// the approved config; pause/resume/stop are durable host-control records.
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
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
import { SessionProcessAdapter } from '../../src/infrastructure/adapters/deepseek-harness/session-process-adapter.js';
import { createDshAcpPeer, probeDshVersion, DshRuntimeConfigSchema } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { ModelRegistry } from '../../src/application/model-registry.js';
import { HttpModelProvider } from '../../src/infrastructure/adapters/model-provider.js';
import { composeRuntimeHost } from '../../src/application/runtime-host.js';
import { LiveDshAuthorizationSchema } from '../../src/domain/agents/live-execution.js';
import { writeFreeProviderPatch } from '../../src/application/canary/free-provider.js';
import { boundaryProofSummary, readBoundaryProof } from '../../src/application/security/boundary-proof.js';
import { readPlanApproval } from '../../src/application/security/approval-token.js';
import { startGatewayProvider } from '../fixtures/phase4c1-model-servers.js';
import { runHostLoop } from '../../src/host/runner.js';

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
  reviewModeByTask: z.record(z.string(), z.string()),
  runtime: DshRuntimeConfigSchema,
  freeProvider: z.strictObject({ patchPath: z.string().min(1), route: z.string().min(1), model: z.string().min(1), baseUrl: z.string().min(1), credentialEnv: z.string().min(1), approvedBy: z.string().min(1), expiresAt: z.string(), freeTierAttestationReference: z.string().min(1) }),
  egress: z.strictObject({
    upstreamOrigin: z.string().min(1), protocol: z.enum(['openai-completions', 'anthropic-messages']),
    budgetPolicy: z.enum(['MONITOR_ONLY', 'LIMIT_ENFORCED']),
    limits: z.strictObject({
      maxProviderRequestsPerPrompt: z.number().int().min(1), maxProviderRequestsPerAttempt: z.number().int().min(1), maxProviderRequestsPerTask: z.number().int().min(1),
      maxProviderRequestsPerRun: z.number().int().min(1), maxOutputTokensPerRequest: z.number().int().min(1),
      maxTotalTokensPerTask: z.number().int().min(1).optional(), maxEstimatedCostPerTask: z.number().int().min(0).optional(),
    }),
    retryMaxAttempts: z.number().int().min(0).max(1),
    firstResponseTimeoutMs: z.number().int().min(100).optional(),
    streamIdleTimeoutMs: z.number().int().min(100).optional(),
    totalTimeoutMs: z.number().int().min(1000).optional(),
  }),
  recovery: z.strictObject({ enabled: z.literal(true), approvedBy: z.string().min(1), scope: z.literal('APPROVED_LOCAL_PATCH_RECOVERY'), maxRecoveriesPerTask: z.number().int().min(1).max(5) }).optional(),
  night: z.strictObject({ timezone: z.string().min(1), start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/), finishRunningTask: z.boolean().default(true) }),
  control: z.strictObject({ statusPath: z.string().min(1), lockPath: z.string().min(1), reportPath: z.string().min(1) }),
  isolation: z.strictObject({ confirmed: z.boolean(), method: z.string().min(1), detail: z.string().min(1) }),
  boundaryProof: z.strictObject({ path: z.string().min(1), maxAgeMs: z.number().int().positive().optional(), expectedUserSid: z.string().optional(), hostProjectPath: z.string().optional(), runtimeRoot: z.string().optional() }).optional(),
  maxRunMs: z.number().int().positive().optional(),
});
type NightConfig = z.infer<typeof ConfigSchema>;

const config: NightConfig = ConfigSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as unknown);
const upstreamCredential = process.env[config.freeProvider.credentialEnv];
if (!upstreamCredential) throw new Error(`FREE_PROVIDER_CREDENTIAL_MISSING: ${config.freeProvider.credentialEnv}`);

// Phase 5B: a real DSH Builder may start only from a current OS boundary proof.
// `isolation.confirmed` in the config is advisory and is never sufficient.
const boundary = config.boundaryProof
  ? readBoundaryProof(config.boundaryProof.path, {
      ...(config.boundaryProof.maxAgeMs !== undefined ? { maxAgeMs: config.boundaryProof.maxAgeMs } : {}),
      ...(config.boundaryProof.expectedUserSid !== undefined ? { expectedUserSid: config.boundaryProof.expectedUserSid } : {}),
      ...(config.boundaryProof.hostProjectPath !== undefined ? { hostProjectPath: config.boundaryProof.hostProjectPath } : {}),
      ...(config.boundaryProof.runtimeRoot !== undefined ? { runtimeRoot: config.boundaryProof.runtimeRoot } : {}),
    })
  : { ok: false as const, code: 'BOUNDARY_PROOF_MISSING' as const, reason: 'boundaryProof is required for a real DSH run' };
if (!boundary.ok) {
  try {
    writeFileSync(config.control.statusPath, JSON.stringify({
      state: 'RUNTIME_ISOLATION_BLOCKED', reason: boundary.reason, code: boundary.code,
      pid: process.pid, at: new Date().toISOString(),
    }, null, 2));
  } catch { /* the blocking decision still applies */ }
  console.error(`RUNTIME_ISOLATION_BLOCKED:${boundary.code}:${boundary.reason}`);
  process.exit(2);
}

function acquireLock(): number {
  const payload = JSON.stringify({ pid: process.pid, hostInstance: randomBytes(8).toString('hex'), startedAt: runtime.now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(config.control.lockPath, 'wx');
      writeSync(fd, payload); closeSync(fd);
      return process.pid;
    }
    catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'EEXIST') throw error;
      let owner: { pid?: number } | null = null;
      try { owner = JSON.parse(readFileSync(config.control.lockPath, 'utf8')) as { pid?: number }; } catch { owner = null; }
      if (owner?.pid && owner.pid !== process.pid) {
        try { process.kill(owner.pid, 0); throw new Error(`NIGHT_HOST_ALREADY_RUNNING:${owner.pid}`); }
        catch (probe) { if ((probe as { code?: string }).code !== 'ESRCH') throw probe; }
      }
      try { unlinkSync(config.control.lockPath); } catch { /* reclaimed below */ }
    }
  }
  throw new Error('NIGHT_HOST_LOCK_UNAVAILABLE');
}

function timeParts(nowIso: string, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(nowIso));
  const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0'), minute = Number(parts.find(part => part.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}
const parseMinute = (value: string): number => { const [hour, minute] = value.split(':').map(Number); return hour! * 60 + minute!; };
function inNightWindow(nowIso: string): boolean {
  const current = timeParts(nowIso, config.night.timezone), start = parseMinute(config.night.start), end = parseMinute(config.night.end);
  return start <= end ? current >= start && current < end : current >= start || current < end;
}


const hostRuntime = runtime;
const db = openDatabase(config.dbPath, 20000);
migrate(db, acceptanceMigrations);
const core = new Core(new SqliteUnitOfWork(db), runtime);
const kernel = new ExecutionKernel(new SqliteExecutionStore(db), hostRuntime);
const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(config.evidenceRoot));
const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts);
const plan = core.getPlan(config.planId), versionId = plan.activeVersionId;
if (!versionId) throw new Error('ACTIVE_VERSION_MISSING');
// Phase 5B: a real Host may only start an approved plan after the trusted
// approval CLI persisted a plan-bound receipt. An actor string is not enough.
const activeVersion = core.getVersion(versionId);
const planApproval = readPlanApproval(kernel, versionId, activeVersion.contentHash, hostRuntime.now());
if (!planApproval.valid) {
  try {
    writeFileSync(config.control.statusPath, JSON.stringify({
      state: 'RUNTIME_APPROVAL_BLOCKED', reason: planApproval.reason, planVersionId: versionId,
      planHash: activeVersion.contentHash, pid: process.pid, at: hostRuntime.now(),
    }, null, 2));
  } catch { /* the blocking decision still applies */ }
  console.error(`RUNTIME_APPROVAL_BLOCKED:${planApproval.reason}`);
  process.exit(2);
}
const approvalSummary = { valid: true as const, approver: planApproval.record.payload.approver, approverSid: planApproval.record.payload.approver_sid, expiresAt: planApproval.record.payload.expires_at, planHash: planApproval.record.payload.plan_hash };
const tasks = core.tasks(versionId), keyByTaskId = new Map(tasks.map(task => [task.id, task.spec.key]));
const gateway = await startGatewayProvider({ taskKeyByTaskId: Object.fromEntries(keyByTaskId), reviewModeByTask: config.reviewModeByTask });
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (!address || typeof address === 'string') { server.close(); reject(new Error('EGRESS_PORT')); return; } const port = address.port; server.close(() => resolve(port)); });
});
const port = await freePort();
const credentialToken = `egress_${randomBytes(24).toString('hex')}`, runToken = randomBytes(16).toString('hex'), patchPath = config.freeProvider.patchPath;
const approvedWritePaths = [...new Set(Object.values(config.worktrees.expectedPathsByTask).flat())];
const proof = writeFreeProviderPatch({
  patchPath, route: config.freeProvider.route, model: config.freeProvider.model, baseUrl: config.freeProvider.baseUrl,
  credentialEnv: config.freeProvider.credentialEnv, standingPermissionMode: config.runtime.permissionMode, maxOutputTokens: config.egress.limits.maxOutputTokensPerRequest,
  maxOutputTokensCap: config.egress.limits.maxOutputTokensPerRequest, retryMaxAttempts: config.egress.retryMaxAttempts, contextWindow: 65536,
  overlayBaseUrl: `http://127.0.0.1:${port}/v1`, overlayApiKeyEnv: 'AGENTFLOW_EGRESS_KEY', overlayRunHeader: 'x-agentflow-egress-run',
  overlayHeaders: { 'x-agentflow-egress-run': runToken },
  toolFs: { applyPatch: true, write: false }, fsObservationPolicy: true,
});
const authorization = LiveDshAuthorizationSchema.parse({
  authorization_id: 'phase4d-night-dev', project_id: config.projectId,
  approved_provider: proof.provider, approved_model: proof.model, approved_model_value: `["${proof.provider}","${proof.model}"]`,
  mode: 'CONTROLLED_WRITE', allowed_tools: ['glob', 'read', 'edit', 'apply_patch'], allowed_paths: [config.directory], allowed_write_paths: approvedWritePaths, allowed_commands: [],
  allow_network: false, workspace_alias: config.workspaceAlias, workspace_aliases: ['closure', ...Object.keys(config.worktrees.expectedPathsByTask).map(key => `wt-${key}`)],
  max_live_calls: 1000, max_estimated_units: 50000, external_account_limit_reference: 'MODELSCOPE_FREE_TIER_NO_HARD_LIMIT_ATTESTED',
  approved_by: config.freeProvider.approvedBy, expires_at: config.freeProvider.expiresAt,
  execution_channel: 'FREE_PROVIDER_TEST',
  free_provider_test: {
    base_url: proof.base_url, provider: proof.provider, model: proof.model, credential_reference: proof.credential_reference,
    patch_sha256: proof.patch_sha256, max_provider_requests_per_prompt: config.egress.limits.maxProviderRequestsPerPrompt,
    concurrency_limit: 1, free_tier_attestation_reference: config.freeProvider.freeTierAttestationReference,
  },
});
const ensurePricing = (key: string, input: Parameters<BudgetService['createPricing']>[0]) => {
  const existing = kernel.store.atomic(tx => tx.list('pricing_snapshots').find(price => price.provider === input.provider && price.modelId === input.modelId && price.pricingVersion === input.pricingVersion));
  return existing ?? budget.createPricing(input, key);
};
const pricing = ensurePricing('phase4d-night-price', {
  provider: config.freeProvider.route, modelId: config.freeProvider.model, currency: 'USD', unitsPerCurrency: 1000000,
  inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(),
  pricingVersion: 'phase4d-night-free-tier', verification: 'UNVERIFIED', pricingSource: 'FREE_TIER_NO_METERED_PRICE',
});
const gatewayPricing = ensurePricing('phase4d-night-gateway-price', {
  provider: 'provider', modelId: config.freeProvider.model, currency: 'USD', unitsPerCurrency: 1000000,
  inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: hostRuntime.now(),
  pricingVersion: 'phase4d-night-gateway-zero-marginal', verification: 'UNVERIFIED', pricingSource: 'LOCAL_DETERMINISTIC_FIXTURE',
});
const runtimeConfig = DshRuntimeConfigSchema.parse({ ...config.runtime, patchPath });
let dshPid = 0, host: ReturnType<typeof composeRuntimeHost> | undefined;
const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, hostRuntime);
const pool = new SessionProcessAdapter(input => {
  const scope = input.scope;
  return createDshAcpPeer(runtimeConfig, {
    cwd: input.cwd, credential: input.credential ?? { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken },
    expectedPatchSha256: proof.patch_sha256,
    onSpawn: receipt => {
      dshPid = receipt.pid;
      // Durable liveness receipt: an evidence-based recovery may only release a
      // writer after this exact process is independently observed as exited.
      if (!scope?.attemptId) return;
      try {
        evidence.recorder('RUNTIME_OBSERVATION', 'dsh-session-process').record({
          attemptId: scope.attemptId, operationId: null, evidenceType: 'AGENT_PROCESS_RECEIPT',
          content: { pid: receipt.pid, parentPid: receipt.parent_pid, executable: receipt.executable_path, startedAt: null },
        }, `auto/dsh-process/${scope.attemptId}/${receipt.pid}`);
      } catch { /* the attempt may already be isolated; the Session result remains authoritative */ }
    },
  });
}, hostRuntime, 900000, {
  credentialFor: scope => ({ name: 'AGENTFLOW_EGRESS_KEY', value: host!.egress!.issueCredential(scope).token }),
  onSessionClosed: (_external, scope) => { if (scope) host!.egress!.revokeAttempt(scope.attemptId); },
}, 'REAL_DSH', { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken });
await registry.registerAdapter(pool);
const workspaces = new LocalWorkspaces();
workspaces.register(config.workspaceAlias, config.workspaceRoot, [config.projectId]);
const isolation = { isolate: async () => ({ confirmed: true, method: 'WINDOWS_TOKEN_PROOF', detail: `boundary proof ${boundary.proof.userSid ?? boundary.proof.user} observed ${boundary.proof.observedAt}; residuals: ${(boundary.proof.residualRisks ?? []).join(',') || 'none'}` }) };
const agents = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces, isolation);
agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));
const models = new ModelRegistry([{
  model_profile_id: 'fake', provider_id: 'provider', display_name: 'Local deterministic PM/Planner/Reviewer', model_alias: 'qwen-local',
  provider_model_id: config.freeProvider.model, api_protocol: 'chat-completions',
  capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, pricing_profile_id: gatewayPricing.pricingVersion,
  enabled: true, quality_rank: 0, timeout_policy: { max_ms: 300000 }, retry_policy: { max_attempts: 1 },
}], (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({ role_id, model_profile_id: 'fake', policy: 'FIXED_MODEL' as const, fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } })));
const provider = new HttpModelProvider({ id: 'provider', kind: 'compatible', protocol: 'chat-completions', base_url: gateway.base_url, secret_ref: 'fake', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, allow_loopback_http: true }, () => 'fake');
const { version: dshVersion } = await probeDshVersion(runtimeConfig);
host = composeRuntimeHost({
  db, projectId: config.projectId, runtimeProfileId: 'phase4d-night-host', runtime: hostRuntime, evidenceRoot: config.evidenceRoot, authorizedRoots: [config.directory],
  modelRegistry: models, providers: [provider], scope: 'CONTROLLED_HOST', mode: 'AGENT_EXECUTION',
  fakeAcceptance: { workspaceRoot: config.integration.root, scope: 'FREE_PROVIDER_TEST' as const },
  adopt: { core, kernel, evidence, attempts, budget, executionGate: gate, agentRegistry: registry, agentOrchestrator: agents },
  agentRuntime: { adapter: pool, acpClient: pool.transportBinding(), workspaces, isolation },
  liveExecution: { authorization, freeProviderProof: proof },
  egress: {
    provider: config.freeProvider.route, model: config.freeProvider.model, protocol: config.egress.protocol, upstreamOrigin: config.egress.upstreamOrigin,
    credentialEnv: config.freeProvider.credentialEnv, pricingSnapshotId: pricing.id, limits: config.egress.limits,
    budgetPolicy: config.egress.budgetPolicy, listenPort: port, credentialToken, runToken,
    ...(config.egress.firstResponseTimeoutMs ? { firstResponseTimeoutMs: config.egress.firstResponseTimeoutMs } : {}),
    ...(config.egress.streamIdleTimeoutMs ? { streamIdleTimeoutMs: config.egress.streamIdleTimeoutMs } : {}),
    ...(config.egress.totalTimeoutMs ? { totalTimeoutMs: config.egress.totalTimeoutMs } : {}),
  },
  autoContinuation: {
    projectId: config.projectId, planId: config.planId, workspaceAlias: config.workspaceAlias, scanMs: 250, maxConcurrentTasks: config.maxConcurrentTasks,
    repair: config.repair, planning: config.planning, tokenBudget: 200000, modelEstimatedCost: 500000, maxOutputTokens: 4096,
    handoffTtlMs: 900000, timeoutMs: 900000,
    ...(config.recovery ? { recovery: config.recovery } : {}),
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
const security = host.security;
const contextBase = { context_type: 'PROJECT' as const, project_id: config.projectId, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const)
  host.contextSources.publishApproved({ ...contextBase, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);

const pid = acquireLock();
// Only the single-instance owner may reconcile Sessions left by a prior Host.
// The current adapter has no live child for those rows, so they are closed once
// without replaying any prompt; this also releases the profile concurrency quota.
for (const session of store.atomic(tx => tx.agentList('agent_sessions').filter(item => item.projectId === config.projectId && item.status !== 'CLOSED')))
  store.atomic(tx => tx.agentReplace('agent_sessions', { ...session, status: 'CLOSED' as const, limitation: 'HOST_RESTART_ORPHAN_CLOSED: previous Host process no longer owns this Session; no prompt replay', rowVersion: session.rowVersion + 1, updatedAt: hostRuntime.now() }, session.rowVersion));
agents.recoverWriterFences();
const startedAt = hostRuntime.now();
const existingWork = kernel.store.atomic(tx => tx.list('task_attempts').length > 0) || store.atomic(tx => tx.agentList('agent_sessions').length > 0);
const previousControl = security.hostControl(config.projectId);
const preservePause = !!previousControl && ['PAUSE_REQUESTED', 'PAUSED'].includes(previousControl.action);
if (previousControl && ['STOPPED', 'STOP_REQUESTED'].includes(previousControl.action)) {
  writeFileSync(config.control.statusPath, JSON.stringify({ state: 'STOPPED', pid, startedAt, updatedAt: hostRuntime.now(), reason: `previous control ${previousControl.action}`, window: { timezone: config.night.timezone, start: config.night.start, end: config.night.end, inWindow: inNightWindow(hostRuntime.now()) } }, null, 2));
  try { unlinkSync(config.control.lockPath); } catch { /* already gone */ }
  db.close(); process.exit(0);
}
security.requestHostControl(config.projectId, existingWork ? 'HOST_RECOVERED' : 'HOST_STARTED', `night-host:${pid}`, existingWork ? 'Recovered an existing durable project run' : 'Started the approved Night Dev run');
// A pause survives the Host process: the boot record above must not silently
// overwrite it, or a restarted Host would resume unattended work.
if (preservePause) security.requestHostControl(config.projectId, 'PAUSE_REQUESTED', `night-host:${pid}`, 'Preserved pause intent across Host restart');

// The supervision loop, status publication and final report live in
// `src/host/runner.ts` and are shared with the production entry point. This
// harness only chooses a deterministic provider; it does not own a second
// state machine, driver or gateway.
const result = await runHostLoop({
  host: host!,
  core,
  kernel,
  budget,
  store,
  security,
  projectId: config.projectId,
  planVersionId: versionId,
  night: config.night,
  control: { statusPath: config.control.statusPath, reportPath: config.control.reportPath },
  dbPath: config.dbPath,
  pid,
  ...(config.maxRunMs !== undefined ? { maxRunMs: config.maxRunMs } : {}),
  statusExtra: () => ({
    dshPid,
    dshVersion,
    egress: host!.egress!.status(),
    isolation: { ...config.isolation, confirmed: true, method: 'WINDOWS_TOKEN_PROOF', proof: boundaryProofSummary(boundary) },
    approval: approvalSummary,
  }),
  reportExtra: () => ({
    dshVersion,
    hostScope: host!.assembly().verification_status,
    isolation: { ...config.isolation, confirmed: true, method: 'WINDOWS_TOKEN_PROOF', proof: boundaryProofSummary(boundary) },
    approval: approvalSummary,
  }),
  onStopped: async (state, reason) => {
    security.requestHostControl(config.projectId, 'STOPPED', `night-host:${pid}`, reason ?? state);
  },
});

try { await host!.shutdown(); } catch { /* durable facts remain */ }
agents.dispose();
pool.dispose();
await gateway.close().catch(() => {});
try { if (existsSync(config.control.lockPath)) unlinkSync(config.control.lockPath); } catch { /* stale lock is reclaimable */ }
db.close();
process.exit(result.state === 'BLOCKED_HUMAN_ACTION' ? 1 : 0);
