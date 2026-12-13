import { randomBytes } from 'node:crypto';
import { DeliveryContractSchema } from '../application/delivery/contract.js';
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, migrate, acceptanceMigrations } from '../infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from '../infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../infrastructure/persistence/sqlite/execution-store.js';
import { SqliteAgentStore } from '../infrastructure/persistence/sqlite/agent-store.js';
import { LocalEvidenceFiles } from '../infrastructure/evidence/local-files.js';
import { LocalWorkspaces } from '../infrastructure/adapters/local-workspaces.js';
import { HttpModelProvider } from '../infrastructure/adapters/model-provider.js';
import { SessionProcessAdapter } from '../infrastructure/adapters/deepseek-harness/session-process-adapter.js';
import { createDshAcpPeer, probeDshVersion } from '../infrastructure/adapters/deepseek-harness/runtime.js';
import { writeFreeProviderPatch } from '../application/canary/free-provider.js';
import { runtime as defaultRuntime } from '../infrastructure/runtime.js';
import { Core } from '../application/core.js';
import { ExecutionKernel } from '../application/execution/kernel.js';
import { EvidenceService } from '../application/execution/evidence.js';
import { AttemptService } from '../application/execution/attempts.js';
import { BudgetService } from '../application/execution/budget.js';
import { ExecutionGate } from '../application/execution/gate.js';
import { AgentRegistry } from '../application/agents/registry.js';
import { AgentOrchestrator } from '../application/agents/orchestrator.js';
import { AgentWorkspaceWriterFence } from '../application/agents/writer-fence.js';
import { ModelRegistry } from '../application/model-registry.js';
import { composeRuntimeHost } from '../application/runtime-host.js';
import { LiveDshAuthorizationSchema } from '../domain/agents/live-execution.js';
import { DshBillingAuthorizationSchema, admitDshCredential, type DshModelAdmission } from '../domain/agents/provider-admission.js';
import { readBoundaryProof, type BoundaryProofResult } from '../application/security/boundary-proof.js';
import { readPlanApproval } from '../application/security/approval-token.js';
import { readLocalPlanApproval } from '../application/security/local-approval.js';
import { ensure } from '../domain/errors.js';
import type { AgentAdapter, JsonRpcPeer, WorkspaceAccess } from '../ports/agent-adapter.js';
import type { ModelProvider } from '../ports/model-provider.js';
import type { Runtime } from '../ports/unit-of-work.js';
import { ProductionHostConfigSchema, assertConfigConsistency, profileIdFor, type ModelSpec, type ProductionHostConfig } from './config.js';

/** Test-only seams. Production never supplies these; the harness does, so both
 * paths exercise the same assembly, driver, gateway and gates. */
export interface ProductionHostDeps {
  readonly providerFactory?: (config: ProductionHostConfig) => Promise<ModelProvider[]>;
  readonly adapterFactory?: (config: ProductionHostConfig, fallback: (input: { cwd: string }) => Promise<JsonRpcPeer>) => AgentAdapter;
  readonly runtime?: Runtime;
  readonly now?: () => string;
}

export type HostGateFailure = {
  readonly state: 'RUNTIME_ISOLATION_BLOCKED' | 'RUNTIME_APPROVAL_BLOCKED' | 'RUNTIME_REJECTION_BLOCKED';
  readonly reason: string;
  readonly code?: string;
};

function writeGateFailure(statusPath: string, failure: HostGateFailure): void {
  try {
    writeFileSync(statusPath, JSON.stringify({ ...failure, pid: process.pid, at: new Date().toISOString() }, null, 2));
  } catch { /* the blocking decision still applies */ }
}

/** Reads the durable operator rejection, if any, for this plan version. */
export function readPlanRejection(db: DatabaseSync, planVersionId: string): { rejected: true; reason: string; approverSid: string } | null {
  const row = db.prepare('SELECT result FROM command_receipts WHERE key = ?').get(`plan-rejection/${planVersionId}`) as { result: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.result) as { rejected?: unknown; reason?: unknown; approver_sid?: unknown };
    if (parsed.rejected !== true) return null;
    return { rejected: true, reason: String(parsed.reason ?? 'operator rejected'), approverSid: String(parsed.approver_sid ?? '') };
  } catch { return null; }
}

export interface ResolvedModel {
  readonly role: 'planner' | 'reviewer' | 'builder';
  readonly spec: ModelSpec;
  readonly profileId: string;
}

export interface ProductionHostAssembly {
  readonly db: DatabaseSync;
  readonly core: Core;
  readonly kernel: ExecutionKernel;
  readonly evidence: EvidenceService;
  readonly attempts: AttemptService;
  readonly budget: BudgetService;
  readonly gate: ExecutionGate;
  readonly agents: AgentOrchestrator;
  readonly adapter: AgentAdapter;
  readonly store: SqliteAgentStore;
  readonly registry: AgentRegistry;
  readonly host: ReturnType<typeof composeRuntimeHost>;
  readonly continuation: NonNullable<ReturnType<typeof composeRuntimeHost>['autoContinuation']>;
  /** Boundary facts. LOCAL_TRUSTED reports "no isolation claimed" rather than
   * fabricating a proof. */
  readonly boundary: BoundaryProofResult | { readonly ok: false; readonly code: 'BOUNDARY_NOT_REQUIRED'; readonly reason: string };
  readonly approval: { valid: boolean; approver?: string; approverSid?: string; expiresAt?: string; reason?: string; mode: 'SEALED' | 'LOCAL' };
  readonly models: readonly ResolvedModel[];
  readonly dshVersion: string;
  readonly planVersionId: string;
  readonly pid: number;
  /** Live Worker facts for status reporting (never used for authorization). */
  workerState(): { dshPid: number; workerUser: string | null };
  shutdown(): Promise<void>;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'model';
}

/** Collapses the three role specs into the model profiles the registry needs. The
 * builder profile is metadata: its real traffic goes through DSH and the egress
 * gateway, but the registry must still route the role. */
export function resolveModels(config: ProductionHostConfig): ResolvedModel[] {
  const reviewer = config.models.reviewer ?? config.models.planner;
  return [
    { role: 'planner', spec: config.models.planner, profileId: profileIdFor(config.models.planner) },
    { role: 'reviewer', spec: reviewer, profileId: profileIdFor(reviewer) },
    { role: 'builder', spec: config.models.builder, profileId: profileIdFor(config.models.builder) },
  ];
}

/** The single runtime assembly for both modes.
 *
 * Everything below the Host gate — EventEngine, continuation driver, egress
 * gateway, formal acceptance, fences — is the existing implementation. This file
 * adds no second state machine, queue or session manager; it only decides *who*
 * runs the DSH worker and which trust inputs are mandatory for the chosen mode. */
export async function assembleProductionHost(rawConfig: unknown, deps: ProductionHostDeps = {}): Promise<ProductionHostAssembly> {
  const config = ProductionHostConfigSchema.parse(rawConfig);
  assertConfigConsistency(config);
  const runtime = deps.runtime ?? defaultRuntime;
  const now = deps.now ?? (() => runtime.now());
  const isolated = config.mode === 'ISOLATED';

  // --- Gate 1: OS principal separation (ISOLATED only) -----------------
  let boundary: ProductionHostAssembly['boundary'];
  if (isolated) {
    const proof = config.boundaryProof!;
    const result = readBoundaryProof(proof.path, {
      ...(proof.maxAgeMs !== undefined ? { maxAgeMs: proof.maxAgeMs } : {}),
      ...(proof.expectedWorkerSid !== undefined ? { expectedWorkerSid: proof.expectedWorkerSid } : {}),
      expectedPrincipalModel: 'SEPARATED_PRINCIPAL' as const,
    });
    if (!result.ok) {
      writeGateFailure(config.control.statusPath, { state: 'RUNTIME_ISOLATION_BLOCKED', reason: result.reason, code: result.code });
      ensure(false, result.code, `Boundary proof rejected: ${result.reason}`);
    }
    ensure(config.worker !== undefined, 'HOST_WORKER_PRINCIPAL_NOT_SEPARATED', 'ISOLATED requires a provisioned Worker principal');
    boundary = result;
  }
  else {
    boundary = { ok: false, code: 'BOUNDARY_NOT_REQUIRED', reason: 'LOCAL_TRUSTED: no OS principal separation is claimed' };
  }

  // --- Open persistent state ------------------------------------------
  const db = openDatabase(config.dbPath, 20000);
  migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
  const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(config.evidenceRoot));
  const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts);
  const plan = core.getPlan(config.planId);
  const planVersionId = plan.activeVersionId;
  if (planVersionId === null || planVersionId === undefined) {
    db.close();
    ensure(false, 'ACTIVE_VERSION_MISSING', 'The plan has no active version');
  }
  const activeVersion = core.getVersion(planVersionId);

  // --- Gate 2: operator approval --------------------------------------
  let approval: ProductionHostAssembly['approval'] = { valid: false, reason: 'APPROVAL_NOT_CHECKED', mode: config.approval.mode };
  if (config.approval.requireReceipt) {
    if (config.approval.mode === 'SEALED') {
      const sealed = readPlanApproval(kernel, planVersionId, activeVersion.contentHash, now());
      if (!sealed.valid) {
        writeGateFailure(config.control.statusPath, { state: 'RUNTIME_APPROVAL_BLOCKED', reason: sealed.reason, code: sealed.reason });
        db.close();
        ensure(false, sealed.reason, `Plan approval rejected: ${sealed.reason}`);
      }
      approval = { valid: true, approver: sealed.record.payload.approver, approverSid: sealed.record.payload.approver_sid, expiresAt: sealed.record.payload.expires_at, mode: 'SEALED' };
    }
    else {
      const local = readLocalPlanApproval(kernel, planVersionId, activeVersion.contentHash);
      if (!local.valid) {
        writeGateFailure(config.control.statusPath, { state: 'RUNTIME_APPROVAL_BLOCKED', reason: local.reason, code: local.reason });
        db.close();
        ensure(false, local.reason, `Plan approval rejected: ${local.reason}. Run: agentflow approve`);
      }
      approval = { valid: true, approver: local.record.operator, ...(local.record.operator_sid ? { approverSid: local.record.operator_sid } : {}), mode: 'LOCAL' };
    }
  }
  // --- Gate 3: durable operator rejection ----------------------------
  const rejection = readPlanRejection(db, planVersionId);
  if (rejection) {
    writeGateFailure(config.control.statusPath, { state: 'RUNTIME_REJECTION_BLOCKED', reason: rejection.reason });
    db.close();
    ensure(false, 'PLAN_REJECTED_BY_OPERATOR', `The operator rejected this plan version: ${rejection.reason}`);
  }

  // --- Providers + Worker adapter -------------------------------------
  const models = resolveModels(config);
  const provider: ModelProvider[] = deps.providerFactory ? await deps.providerFactory(config) : buildProviders(models);

  const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
  let dshPid = 0;
  const workerState = () => ({ dshPid, workerUser: config.worker?.user ?? null });
  const credentialToken = `egress_${randomBytes(24).toString('hex')}`, runToken = randomBytes(16).toString('hex');
  const port = await freePort();
  const approvedWritePaths = [...new Set(Object.values(config.worktrees.expectedPathsByTask).flat())];
  const patchPath = config.runtime.patchPath;
  const builderSpec = config.models.builder;
  // The overlay rewrites DSH's provider entry so every Builder request hits the
  // Host-owned gateway. `writeFreeProviderPatch` is the existing, already-tested
  // overlay writer; its free-tier channel label is not used here.
  const proof = patchPath
    ? writeFreeProviderPatch({
        patchPath, route: builderSpec.providerId, model: builderSpec.model, baseUrl: builderSpec.baseUrl,
        credentialEnv: builderSpec.credentialEnv, standingPermissionMode: 'read-only',
        maxOutputTokens: config.egress.limits.maxOutputTokensPerRequest, maxOutputTokensCap: config.egress.limits.maxOutputTokensPerRequest,
        retryMaxAttempts: Math.min(1, config.egress.retryMaxAttempts), contextWindow: 65536,
        overlayBaseUrl: `http://127.0.0.1:${port}/v1`, overlayApiKeyEnv: 'AGENTFLOW_EGRESS_KEY',
        overlayRunHeader: 'x-agentflow-egress-run', overlayHeaders: { 'x-agentflow-egress-run': runToken },
        toolFs: { applyPatch: true, write: false }, fsObservationPolicy: true,
      })
    : undefined;

  const channel = config.executionChannel;
  ensure(channel !== 'PAID_PROVIDER' || Boolean(config.billingAttestation), 'BILLING_ATTESTATION_REQUIRED', 'Paid provider execution requires billingAttestation: state the external account hard limit that bounds this run');
  if (channel === 'FREE_PROVIDER_TEST') {
    ensure(Boolean(config.freeTierAttestation), 'FREE_TIER_ATTESTATION_REQUIRED', 'FREE_PROVIDER_TEST requires freeTierAttestation: state where the Builder endpoint is declared free of charge');
    ensure(proof !== undefined, 'FREE_PROVIDER_PROOF_MISSING', 'FREE_PROVIDER_TEST requires the generated egress overlay proof');
  }
  const freeProviderTest = channel === 'FREE_PROVIDER_TEST' && proof && config.freeTierAttestation
    ? {
        base_url: proof.base_url, provider: proof.provider, model: proof.model,
        credential_reference: proof.credential_reference, patch_sha256: proof.patch_sha256,
        max_provider_requests_per_prompt: 64, concurrency_limit: Math.min(config.maxConcurrentTasks, 3),
        free_tier_attestation_reference: config.freeTierAttestation,
      }
    : undefined;
  const authorization = LiveDshAuthorizationSchema.parse({
    authorization_id: `phase5c-${config.mode.toLowerCase()}`,
    project_id: config.projectId,
    approved_provider: builderSpec.providerId,
    approved_model: builderSpec.model,
    approved_model_value: `["${builderSpec.providerId}","${builderSpec.model}"]`,
    mode: 'CONTROLLED_WRITE', allowed_tools: ['glob', 'read', 'edit', 'apply_patch'],
    allowed_paths: [config.directory], allowed_write_paths: approvedWritePaths, allowed_commands: [],
    allowed_create_paths: DeliveryContractSchema.safeParse(config.formal.contract).data?.createPaths,
    allow_network: false, workspace_alias: config.workspaceAlias,
    workspace_aliases: ['closure', ...Object.keys(config.worktrees.expectedPathsByTask).map(key => `wt-${key}`)],
    max_live_calls: config.maxLiveCalls, max_estimated_units: 50000,
    external_account_limit_reference: 'OPERATOR_DECLARED_PROVIDER_SCOPE',
    approved_by: approval.approver ?? 'unapproved',
    expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    execution_channel: channel,
    ...(freeProviderTest ? { free_provider_test: freeProviderTest } : {}),
  });

  // --- Paid-execution authority ---------------------------------------
  // The dispatch guard re-validates this inside the transaction that reserves the
  // call seat, so `run` cannot send a paid Builder prompt without it. The credential
  // named here is the short-lived egress token DSH receives, never the provider key:
  // the Host keeps that one and injects it upstream.
  const billing = channel === 'PAID_PROVIDER'
    ? {
        authorization: DshBillingAuthorizationSchema.parse({
          authorization_id: `agentflow-run-${config.mode.toLowerCase()}`,
          project_id: config.projectId,
          provider: builderSpec.providerId,
          model: builderSpec.model,
          approved_model_value: authorization.approved_model_value,
          credential_route: 'API_KEY_ENV',
          credential_reference: 'AGENTFLOW_EGRESS_KEY',
          max_live_calls: config.maxLiveCalls,
          max_provider_requests_per_prompt: config.egress.limits.maxProviderRequestsPerPrompt,
          max_prompt_bytes: 262144,
          max_estimated_units: 50000,
          external_account_limit_reference: config.billingAttestation!,
          budget_enforcement: 'EXTERNAL_ACCOUNT_LIMIT_ATTESTED',
          budget_enforcement_reference: config.billingAttestation!,
          approved_by: approval.approver ?? 'unapproved',
          expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
        }),
        credential: admitDshCredential(
          { route: 'API_KEY_ENV', reference: 'AGENTFLOW_EGRESS_KEY' },
          { ...process.env, AGENTFLOW_EGRESS_KEY: credentialToken },
          config.runtime.dshHome,
        ),
        // Provisional: replaced from the live session's advertised catalog by the
        // AgentOrchestrator as soon as session/new reports it.
        model: {
          status: 'NOT_ADVERTISED', requested_model_value: authorization.approved_model_value,
          advertised_values: [], provider: builderSpec.providerId, model: builderSpec.model, source: 'ACP_SESSION_CONFIG',
        } satisfies DshModelAdmission,
      }
    : undefined;

  const spawnPeer = async (input: { cwd: string; credential?: { name: string; value: string } }) => createDshAcpPeer(config.runtime, {
    cwd: input.cwd,
    credential: input.credential ?? { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken },
    ...(proof ? { expectedPatchSha256: proof.patch_sha256 } : {}),
    ...(config.worker ? { workerIdentity: config.worker } : {}),
    onSpawn: (receipt) => { dshPid = receipt.pid; },
  });

  const pool = new SessionProcessAdapter(input => spawnPeer(input), runtime, 900000, {
    credentialFor: scope => ({ name: 'AGENTFLOW_EGRESS_KEY', value: host!.egress!.issueCredential(scope).token }),
    onSessionClosed: (_external, scope) => { if (scope) host!.egress!.revokeAttempt(scope.attemptId); },
  }, 'REAL_DSH', { name: 'AGENTFLOW_EGRESS_KEY', value: credentialToken });
  const adapter = deps.adapterFactory ? deps.adapterFactory(config, spawnPeer) : pool;
  await registry.registerAdapter(adapter);

  const workspaces = new LocalWorkspaces();
  workspaces.register(config.workspaceAlias, config.workspaceRoot, [config.projectId]);
  const principal = config.worker ? 'WINDOWS_SEPARATE_PRINCIPAL' : 'LOCAL_TRUSTED_SHARED_PRINCIPAL';
  const isolation = { isolate: async () => ({ confirmed: true as const, method: principal, detail: `${config.mode}; worker=${config.worker?.user ?? 'same-as-host'}` }) };
  const agents = new AgentOrchestrator(store, registry, kernel, evidence, attempts, budget, gate, workspaces as unknown as WorkspaceAccess, isolation as never);
  agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));

  const modelRegistry = buildModelRegistry(models, kernel, budget, runtime);
  const { version: dshVersion } = await probeDshVersion(config.runtime);
  const host = composeRuntimeHost({
    db, projectId: config.projectId, runtimeProfileId: `phase5c-${config.mode.toLowerCase()}`, runtime, evidenceRoot: config.evidenceRoot,
    authorizedRoots: [config.directory], modelRegistry, providers: provider,
    scope: 'CONTROLLED_HOST', mode: 'AGENT_EXECUTION',
    fakeAcceptance: { workspaceRoot: config.integration.root, scope: 'FREE_PROVIDER_TEST' as const },
    adopt: { core, kernel, evidence, attempts, budget, executionGate: gate, agentRegistry: registry, agentOrchestrator: agents },
    agentRuntime: { adapter, acpClient: (adapter as { transportBinding?: () => JsonRpcPeer }).transportBinding?.() ?? pool.transportBinding(), workspaces, isolation: isolation as never },
    liveExecution: { authorization, ...(freeProviderTest && proof ? { freeProviderProof: proof } : {}) },
    ...(billing ? { billingExecution: billing } : {}),
    egress: {
      provider: builderSpec.providerId, model: builderSpec.model,
      protocol: builderSpec.protocol, upstreamOrigin: new URL(builderSpec.baseUrl).origin,
      credentialEnv: builderSpec.credentialEnv, pricingSnapshotId: pricingFor(kernel, budget, runtime, builderSpec).id,
      limits: config.egress.limits, budgetPolicy: config.egress.budgetPolicy,
      retryMaxAttempts: config.egress.retryMaxAttempts,
      minRequestIntervalMs: config.egress.minRequestIntervalMs,
      transientRetryBudgetMs: config.egress.transientRetryBudgetMs,
      retryBaseDelayMs: config.egress.retryBaseDelayMs,
      listenPort: port, credentialToken, runToken,
      ...(config.egress.firstResponseTimeoutMs ? { firstResponseTimeoutMs: config.egress.firstResponseTimeoutMs } : {}),
      ...(config.egress.streamIdleTimeoutMs ? { streamIdleTimeoutMs: config.egress.streamIdleTimeoutMs } : {}),
      ...(config.egress.totalTimeoutMs ? { totalTimeoutMs: config.egress.totalTimeoutMs } : {}),
    },
    autoContinuation: {
      projectId: config.projectId, planId: config.planId, workspaceAlias: config.workspaceAlias,
      scanMs: 250, maxConcurrentTasks: config.maxConcurrentTasks, repair: config.repair, planning: config.planning,
      tokenBudget: 200000, modelEstimatedCost: 500000, maxOutputTokens: 4096, handoffTtlMs: 900000, timeoutMs: 900000,
      ...(config.recovery ? { recovery: config.recovery } : {}),
      roles: {
        pm: { contractId: config.roles.pm!, budgetAccountId: config.budgets.pm! },
        planner: { contractId: config.roles.planner!, budgetAccountId: config.budgets.planner! },
        builder: { contractId: config.roles.builder!, budgetAccountId: config.budgets.builder! },
        reviewer: { contractId: config.roles.reviewer!, budgetAccountId: config.budgets.reviewer! },
      },
      worktrees: config.worktrees,
      integration: { ...config.integration, formal: config.formal },
      // A Host run never accepts a fixture review, in either mode.
      reviewTrustMode: 'PRODUCTION',
    },
  });
  ensure(host.egress !== undefined, 'HOST_EGRESS_MISSING', 'The production Host must own an egress gateway');
  const started = await host.egress.start();
  ensure(started.base_url === `http://127.0.0.1:${port}`, 'EGRESS_PORT_MISMATCH', 'The egress gateway did not bind the expected loopback port');
  const continuation = host.autoContinuation;
  ensure(continuation !== undefined, 'CONTINUATION_MISSING', 'Auto continuation must be composed for a production run');

  // Approved context facts only — no model-authored text enters here.
  const contextBase = { context_type: 'PROJECT' as const, project_id: config.projectId, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
  for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const)
    host.contextSources.publishApproved({ ...contextBase, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);

  // Only the single-instance owner may reconcile Sessions left by a prior Host.
  for (const session of store.atomic(tx => tx.agentList('agent_sessions').filter(item => item.projectId === config.projectId && item.status !== 'CLOSED')))
    store.atomic(tx => tx.agentReplace('agent_sessions', { ...session, status: 'CLOSED' as const, limitation: 'HOST_RESTART_ORPHAN_CLOSED: previous Host process no longer owns this Session; no prompt replay', rowVersion: session.rowVersion + 1, updatedAt: runtime.now() }, session.rowVersion));
  agents.recoverWriterFences();

  return {
    db, core, kernel, evidence, attempts, budget, gate, agents, adapter, store, registry, host, continuation,
    boundary, dshVersion, planVersionId, pid: process.pid, workerState, models, approval,
    async shutdown() {
      try { continuation.stop(); } catch { /* durable facts remain */ }
      try { await host.shutdown(); } catch { /* durable facts remain */ }
      try { agents.dispose(); } catch { /* durable facts remain */ }
      try { pool.dispose(); } catch { /* durable facts remain */ }
      try { db.close(); } catch { /* durable facts remain */ }
    },
  };
}

/** One HttpModelProvider per distinct endpoint; one ModelProfile per model. */
function buildProviders(models: readonly ResolvedModel[]): ModelProvider[] {
  const seen = new Set<string>();
  const providers: ModelProvider[] = [];
  for (const entry of models) {
    const spec = entry.spec;
    const secret = process.env[spec.credentialEnv];
    ensure(secret !== undefined && secret.length > 0, 'PROVIDER_CREDENTIAL_MISSING', `Provider credential ${spec.credentialEnv} is required for the ${entry.role} model`);
    const key = `${spec.providerId}|${spec.baseUrl}|${spec.protocol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    providers.push(new HttpModelProvider({
      id: spec.providerId, kind: 'compatible', protocol: 'chat-completions',
      base_url: spec.baseUrl, secret_ref: spec.credentialEnv,
      capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false },
      allow_loopback_http: new URL(spec.baseUrl).hostname === '127.0.0.1',
      ...(spec.acceptResponseModel ? { accept_response_model: spec.acceptResponseModel } : {}),
    }, () => secret));
  }
  return providers;
}

function buildModelRegistry(models: readonly ResolvedModel[], kernel: ExecutionKernel, budget: BudgetService, runtime: Runtime): ModelRegistry {
  const unique = new Map<string, ModelSpec>();
  for (const entry of models) unique.set(entry.profileId, entry.spec);
  const profiles = [...unique.entries()].map(([profileId, spec]) => ({
    model_profile_id: profileId,
    provider_id: spec.providerId,
    display_name: spec.displayName ?? `${spec.model} (${spec.providerId})`,
    model_alias: spec.model,
    provider_model_id: spec.model,
    api_protocol: 'chat-completions' as const,
    capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false },
    pricing_profile_id: pricingFor(kernel, budget, runtime, spec).pricingVersion,
    enabled: true, quality_rank: 0,
    timeout_policy: { max_ms: 300000 }, retry_policy: { max_attempts: 1 },
  }));
  const byRole = new Map(models.map(entry => [entry.role, entry.profileId]));
  const routes = (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({
    role_id,
    model_profile_id: role_id === 'pm' || role_id === 'planner'
      ? byRole.get('planner')!
      : role_id === 'reviewer' ? byRole.get('reviewer')! : byRole.get('builder')!,
    policy: 'FIXED_MODEL' as const,
    fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false },
  }));
  return new ModelRegistry(profiles, routes);
}

function pricingFor(kernel: ExecutionKernel, budget: BudgetService, runtime: Runtime, spec: ModelSpec) {
  const version = `phase5c-local-${slug(spec.providerId)}-${slug(spec.model)}`;
  const existing = kernel.store.atomic(tx => tx.list('pricing_snapshots').find(price => price.provider === spec.providerId && price.modelId === spec.model && price.pricingVersion === version));
  return existing ?? budget.createPricing({
    provider: spec.providerId, modelId: spec.model, currency: 'USD', unitsPerCurrency: 1000000,
    inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(),
    pricingVersion: version, verification: 'UNVERIFIED', pricingSource: 'OPERATOR_DECLARED_PRICING_PENDING',
  }, version);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('EGRESS_PORT')); return; }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

/** Acquires the single-instance control lock. Returns the pid it wrote. */
export function acquireHostLock(lockPath: string, now: () => string = () => new Date().toISOString()): number {
  const payload = JSON.stringify({ pid: process.pid, hostInstance: randomBytes(8).toString('hex'), startedAt: now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, payload); closeSync(fd);
      return process.pid;
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
      let owner: { pid?: number } | null = null;
      try { owner = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }; } catch { owner = null; }
      if (owner?.pid && owner.pid !== process.pid) {
        try { process.kill(owner.pid, 0); throw new Error(`HOST_ALREADY_RUNNING:${owner.pid}`); }
        catch (probe) { if ((probe as { code?: string }).code !== 'ESRCH') throw probe; }
      }
      try { unlinkSync(lockPath); } catch { /* reclaimed below */ }
    }
  }
  throw new Error('HOST_LOCK_UNAVAILABLE');
}
