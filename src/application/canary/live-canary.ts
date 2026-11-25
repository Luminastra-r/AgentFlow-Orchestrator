import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { Core } from '../core.js';
import { composeRuntimeHost } from '../runtime-host.js';
import { SqliteUnitOfWork } from '../../infrastructure/persistence/sqlite/unit-of-work.js';
import { openDatabase, migrate, acceptanceMigrations } from '../../infrastructure/persistence/sqlite/database.js';
import { runtime as defaultRuntime } from '../../infrastructure/runtime.js';
import { ModelRegistry } from '../model-registry.js';
import { type ModelCapabilities, type Protocol } from '../../domain/model-gateway.js';
import { HttpModelProvider } from '../../infrastructure/adapters/model-provider.js';
import { LocalWorkspaces } from '../../infrastructure/adapters/local-workspaces.js';
import { DeepSeekHarnessAdapter } from '../../infrastructure/adapters/deepseek-harness/adapter.js';
import { createDshAcpPeer, probeDshVersion, DshRuntimeConfigSchema } from '../../infrastructure/adapters/deepseek-harness/runtime.js';
import { readDshNativeUsage, readDshRequestEvidence } from '../../infrastructure/adapters/deepseek-harness/native-usage.js';
import { defaultRoleContractConfig } from '../roles/role-service.js';
import type { RoleContractConfig } from '../../domain/role-context.js';
import { LiveDshAuthorizationSchema, liveAuthorizationDigest } from '../../domain/agents/live-execution.js';
import { DshBillingAuthorizationSchema, DshCredentialConfigSchema, admitDshModel, LOCAL_TEST_CREDENTIAL_ENV, LOCAL_TEST_CREDENTIAL_VALUE, type CredentialAdmission, type DshModelAdmission, type LocalProviderProof } from '../../domain/agents/provider-admission.js';
import { admitCredentialForRuntime, auditProviderCallPath } from '../agents/provider-admission.js';
import { priceUsage } from '../../domain/execution/state-machines.js';
import { ensure } from '../../domain/errors.js';
import { prepareControlledRepository, inspectCanaryDiff, runCanaryTest, hashCanaryFiles } from './controlled-repository.js';
import { LocalModelStepSchema, startLocalProviderServer, writeLocalProviderPatch, type LocalProviderServer } from './local-provider.js';
import type { ExecutionContract } from '../../domain/execution/contract.js';

export const CanaryConfigSchema = z.strictObject({
  runtime: DshRuntimeConfigSchema,
  workspace: z.string().min(1),
  database: z.string().min(1),
  evidenceRoot: z.string().min(1),
  mode: z.enum(['READ_ONLY', 'CONTROLLED_WRITE']),
  channel: z.enum(['PAID_PROVIDER', 'LOCAL_PROVIDER_TEST']).default('PAID_PROVIDER'),
  /** A local test is always an explicit, loopback-only script; no credential value is accepted. */
  localProvider: z.strictObject({
    patchPath: z.string().min(1),
    steps: z.array(LocalModelStepSchema).min(1).max(32),
    maxRequests: z.number().int().min(1).max(64),
    retryMaxAttempts: z.number().int().min(0).max(1).default(0),
    expectation: z.enum(['TASK_SUCCESS', 'PERMISSION_DENY_NO_SIDE_EFFECT', 'PROVIDER_ERROR_NO_RETRY', 'RETRY_THEN_SUCCESS']).default('TASK_SUCCESS'),
  }).optional(),
  model: z.strictObject({ provider: z.string().min(1), model: z.string().min(1), opaque: z.string().min(1) }),
  /** Omitted for the local channel; paid execution always requires it. */
  authorization: LiveDshAuthorizationSchema.omit({ project_id: true, execution_channel: true, local_provider_test: true }),
  credential: DshCredentialConfigSchema.optional(),
  billing: DshBillingAuthorizationSchema.omit({ project_id: true }).optional(),
  pricing: z.strictObject({
    currency: z.string().regex(/^[A-Z]{3}$/), unitsPerCurrency: z.number().int().positive(), inputPrice: z.number().int().nonnegative(),
    outputPrice: z.number().int().nonnegative(), cachedInputPrice: z.number().int().nonnegative(), tokensPerPriceUnit: z.number().int().positive(),
    pricingVersion: z.string().min(1), verification: z.enum(['VERIFIED', 'UNVERIFIED']), pricingSource: z.string().min(1).optional(),
  }).optional(),
  execute: z.boolean().default(false),
  timeoutMs: z.number().int().min(100).max(3500000).default(300000),
});

const opaqueCapabilities: ModelCapabilities = { streaming: false, streaming_usage: false, json_object: false, reasoning: false };
const noSecret = (_reference: string) => undefined;

/** A declared provider for Host Assembly only; the live path goes through DSH and never calls this object. */
function declarationProvider(provider: string, protocol: Protocol): HttpModelProvider {
  return new HttpModelProvider({ id: provider, kind: 'compatible', base_url: 'http://127.0.0.1:1/v1', protocol, secret_ref: 'CANARY_UNUSED_NO_SECRET', capabilities: { ...opaqueCapabilities }, allow_loopback_http: true }, noSecret);
}

function subset(proof: { verification_status: string; missing_components: readonly string[]; unresolved_dependencies: readonly string[]; capability_mismatches: readonly string[]; gateway_coverage_status: string; probe_registration_status: string; recovery_registration_status: string }) {
  return {
    verification_status: proof.verification_status,
    missing_components: [...proof.missing_components],
    unresolved_dependencies: [...proof.unresolved_dependencies],
    capability_mismatches: [...proof.capability_mismatches],
    gateway_coverage_status: proof.gateway_coverage_status,
    probe_registration_status: proof.probe_registration_status,
    recovery_registration_status: proof.recovery_registration_status,
  };
}

const canaryContract = (mode: 'READ_ONLY' | 'CONTROLLED_WRITE'): ExecutionContract => ({
  expectedOperationTypes: ['AGENT_DISPATCH'],
  requiredOperationTypes: ['AGENT_DISPATCH'],
  minimumSuccessfulOperations: { AGENT_DISPATCH: 1 },
  maximumOperationCount: 1,
  requiredEvidenceTypes: mode === 'READ_ONLY'
    ? ['AGENT_PROTOCOL_EVENT', 'AGENT_USAGE_OBSERVABILITY', 'AGENT_EXECUTION_LOG']
    : ['AGENT_PROTOCOL_EVENT', 'AGENT_USAGE_OBSERVABILITY', 'AGENT_EXECUTION_LOG', 'GIT_DIFF_VERIFICATION', 'TEST_REPORT'],
  expectedOutputCount: 1,
  completionConditions: { requireTests: mode === 'CONTROLLED_WRITE', requireInputOutputMapping: false, requireSettledCosts: false },
});

export async function runLiveCanary(raw: unknown) {
  const config = CanaryConfigSchema.parse(raw), projectRuntime = defaultRuntime;
  const localChannel = config.channel === 'LOCAL_PROVIDER_TEST';
  let localServer: LocalProviderServer | undefined, localProof: LocalProviderProof | undefined;
  const runtimeConfig = localChannel ? DshRuntimeConfigSchema.parse({ ...config.runtime, patchPath: config.localProvider!.patchPath }) : config.runtime;
  if (localChannel) {
    ensure(config.localProvider, 'LOCAL_PROVIDER_CONFIG', 'The local test channel requires a loopback provider script');
    ensure(!config.runtime.patchPath || resolve(config.runtime.patchPath) === resolve(config.localProvider.patchPath), 'LOCAL_PROVIDER_PATCH', 'Runtime patch and local provider patch differ');
    ensure(config.runtime.permissionMode === 'read-only', 'LOCAL_PROVIDER_PERMISSION', 'The local permission proof requires the read-only standing sandbox');
    ensure(config.mode === config.authorization.mode, 'LOCAL_PROVIDER_AUTHORIZATION', 'Canary mode differs from the authorization mode');
    ensure(config.model.provider === 'deepseek-official' && config.model.model === 'deepseek-flash' && config.model.opaque === JSON.stringify([config.model.provider, config.model.model]), 'LOCAL_PROVIDER_MODEL', 'The local channel admits only deepseek-official/deepseek-flash with the exact opaque value');
    ensure(!config.billing, 'LOCAL_PROVIDER_BILLING', 'A local test channel must not carry a paid billing authorization');
    ensure(!config.pricing, 'LOCAL_PROVIDER_BILLING', 'A local test channel cannot settle provider pricing');
    localServer = await startLocalProviderServer({ steps: config.localProvider.steps, maxRequests: config.localProvider.maxRequests });
    try {
      localProof = writeLocalProviderPatch({ runtime: config.runtime, patchPath: config.localProvider.patchPath, baseUrl: localServer.base_url, retryMaxAttempts: config.localProvider.retryMaxAttempts });
    }
    catch (error) {
      await localServer.close().catch(() => { /* report the patch failure, not a teardown failure */ });
      throw error;
    }
  }
  const credentialConfig = DshCredentialConfigSchema.parse(config.credential ?? { route: 'API_KEY_ENV', reference: 'DEEPSEEK_API_KEY', account_login_attested: false });
  const credentialAdmission: { admission: CredentialAdmission; env?: { name: string; value: string }; provider_route: string | null } = localChannel
    ? { admission: { route: 'API_KEY_ENV', reference: LOCAL_TEST_CREDENTIAL_ENV, status: 'PRESENT', source: 'PROCESS_ENV', detail: 'Loopback fixture marker; not a paid provider credential' }, env: { name: LOCAL_TEST_CREDENTIAL_ENV, value: LOCAL_TEST_CREDENTIAL_VALUE }, provider_route: 'deepseek-official' }
    : admitCredentialForRuntime({ runtime: runtimeConfig, credential: credentialConfig, env: process.env });
  if (config.execute && !localChannel) {
    if (!config.billing)
      return { status: 'REAL_TASK_PENDING_AUTHORIZATION', reason: 'No billing authorization was supplied', credentialAdmission: credentialAdmission.admission };
    if (!['PRESENT', 'ACCOUNT_ATTESTED_UNVERIFIED'].includes(credentialAdmission.admission.status))
      return { status: 'BLOCKED_CREDENTIAL', reason: credentialAdmission.admission.detail, credentialAdmission: credentialAdmission.admission };
    if (config.billing.credential_route !== credentialConfig.route || config.billing.credential_reference !== credentialConfig.reference)
      return { status: 'BLOCKED_CREDENTIAL_ROUTE', reason: 'Billing authorization names a different credential route or reference', credentialAdmission: credentialAdmission.admission };
    if (config.billing.budget_enforcement !== 'EXTERNAL_ACCOUNT_LIMIT_ATTESTED' || !config.billing.budget_enforcement_reference)
      return { status: 'BLOCKED_BUDGET_ENFORCEMENT', reason: 'Paid execution requires an attested external account hard limit; no pre-send request cap is enforceable in this DSH version', credentialAdmission: credentialAdmission.admission };
  }
  if (config.execute && localChannel)
    ensure(localServer && localProof && config.localProvider, 'LOCAL_PROVIDER_PROOF_MISSING', 'Local execution requires the loopback fixture and its overlay proof');
  const repository = prepareControlledRepository(resolve(config.workspace));
  const db = openDatabase(resolve(config.database));
  migrate(db, acceptanceMigrations);
  let cleanup: (() => void) | undefined;
  try {
    const core = new Core(new SqliteUnitOfWork(db), projectRuntime);
    const project = core.createProject({ name: `Phase 4B canary ${config.mode}`, repositoryPath: repository.root }, 'canary-project');
    const plan = core.createPlan(project.id, 'Phase 4B canary plan', 'canary-plan');
    const snapshot = {
      requirements: ['CANARY-1'],
      tasks: [{
        key: 'canary-task',
        title: config.mode === 'READ_ONLY' ? 'Read the canary CLI and report the add() defect without modifying files' : 'Fix the canary CLI add() defect in src/math.ts and run the approved test',
        requirementIds: ['CANARY-1'],
        expectedOutputs: [config.mode === 'READ_ONLY' ? 'analysis report with file references' : 'git diff and passing test report'],
        requiredChecks: config.mode === 'CONTROLLED_WRITE' ? ['canary-node-test'] : [],
        reviewerRequired: false,
        executionContract: canaryContract(config.mode),
      }],
      dependencies: [],
      milestones: [],
    };
    const version = core.createVersion(plan.id, null, snapshot, 'canary-version');
    core.approveVersion(version.id, 1, version.contentHash, 'phase4a-canary', 'canary-approve');
    core.activateVersion(version.id, null, 'canary-active');
    core.refreshReadiness(version.id, 'canary-ready');
    const task = core.tasks(version.id)[0]!;

    const { version: dshVersion } = await probeDshVersion(runtimeConfig);
    const peer = await createDshAcpPeer(runtimeConfig, { cwd: repository.root, ...(credentialAdmission.env && (localChannel || config.execute) ? { credential: credentialAdmission.env } : {}) }), adapter = new DeepSeekHarnessAdapter(peer, projectRuntime, config.timeoutMs, 'REAL_DSH');
    cleanup = () => { adapter.dispose(); peer.close(); };
    const modelRegistry = new ModelRegistry([{
      model_profile_id: 'dsh-live-model', provider_id: config.model.provider, display_name: `${config.model.model} via DSH`, model_alias: config.model.model,
      provider_model_id: config.model.opaque, api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: false, reasoning: false },
      pricing_profile_id: 'unset', enabled: true, quality_rank: 0, timeout_policy: { max_ms: config.timeoutMs }, retry_policy: { max_attempts: 1 },
    }], [{ role_id: 'builder', model_profile_id: 'dsh-live-model', policy: 'FIXED_MODEL', fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } }]);
    const workspaces = new LocalWorkspaces();
    workspaces.register('canary', repository.root, [project.id]);
    const authorization = LiveDshAuthorizationSchema.parse({
      ...config.authorization, project_id: project.id,
      ...(localChannel ? {
        execution_channel: 'LOCAL_PROVIDER_TEST',
        local_provider_test: {
          base_url: localProof!.base_url, provider: localProof!.provider, model: localProof!.model,
          credential_reference: localProof!.credential_reference, patch_sha256: localProof!.patch_sha256,
          max_provider_requests_per_prompt: config.localProvider!.maxRequests,
        },
      } : {}),
    });
    const billing = !localChannel && config.billing ? DshBillingAuthorizationSchema.parse({ ...config.billing, project_id: project.id }) : undefined;
    const provisionalModel: DshModelAdmission = { status: 'NOT_ADVERTISED', requested_model_value: config.model.opaque, advertised_values: [], provider: config.model.provider, model: config.model.model, source: 'ACP_SESSION_CONFIG' };
    const host = composeRuntimeHost({
      db, projectId: project.id, runtimeProfileId: 'phase4b-canary', evidenceRoot: resolve(config.evidenceRoot), authorizedRoots: [dirname(repository.root)],
      modelRegistry, providers: [declarationProvider(config.model.provider, 'chat-completions')], credentialResolver: { resolve: noSecret }, scope: 'CONTROLLED_HOST', mode: 'AGENT_EXECUTION', runtime: projectRuntime,
      agentRuntime: { adapter, acpClient: peer, workspaces, isolation: { isolate: async () => ({ confirmed: false, method: 'NO_OS_ISOLATION_VERIFIED', detail: 'Phase 4B canary has no verified OS isolation; UNKNOWN state remains quarantined' }) } },
      liveExecution: { authorization, ...(localProof ? { localProviderProof: localProof } : {}) },
      ...(billing ? { billingExecution: { authorization: billing, credential: credentialAdmission.admission, model: provisionalModel } } : {}),
    });
    await host.agentRegistry.registerAdapter(adapter);
    const profile = host.agentRegistry.registerProfile({
      agentId: 'builder', agentName: 'Phase 4B live Builder', adapterType: adapter.id, contractVersion: '1', runtimeProfile: 'phase4b-canary',
      defaultModel: config.model.opaque, agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission', 'event_streaming'],
      permissionScope: { projectIds: [project.id], workspaceAliases: ['canary'], allowPathDisclosure: true, readArtifacts: true },
      concurrencyLimit: 1, timeoutPolicy: { requestMs: config.timeoutMs, cancelMs: 10000 }, enabled: true,
    }, 'canary-profile');
    const readOnly = config.mode === 'READ_ONLY';
    const roleBinding = {
      project_id: project.id, role_id: 'builder',
      execution_backend: { kind: 'AGENT_ADAPTER' as const, agent_profile_id: profile.id },
      permission_scope: { task_ids: [task.id], workspace_aliases: ['canary'], read_roots: [repository.root], write_roots: readOnly ? [] : [repository.root] },
      model_routing_policy: { policy: 'FIXED_MODEL' as const, allowed_profile_ids: ['dsh-live-model'], requires_escalation_reason: false },
      context_policy: { required_types: [] as [], optional_types: ['INCIDENT', 'EVIDENCE'] as ('INCIDENT' | 'EVIDENCE')[], max_tokens: 50000, sensitivity_ceiling: 'PROJECT' as const },
      ...(readOnly ? {
        allowed_actions: ['READ_PROJECT_CONTEXT', 'READ_SOURCE_CODE', 'READ_BUDGET', 'SUBMIT_TASK_RESULT'] as RoleContractConfig['allowed_actions'],
        forbidden_actions: ['MODIFY_SOURCE_CODE', 'EXECUTE_TESTS', 'PROPOSE_PLAN', 'REQUEST_REPLAN', 'REVIEW_MILESTONE', 'REQUEST_ESCALATION', 'MANAGE_AGENT_SESSION'] as RoleContractConfig['forbidden_actions'],
      } : {}),
    };
    const role = host.agentRegistry.registerRoleContract(defaultRoleContractConfig('BUILDER', roleBinding), 'canary-role');
    const account = host.budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: authorization.max_estimated_units, reservationLimit: authorization.max_estimated_units, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, 'canary-budget');
    const attempt = host.attempts.create(task.id, 'builder', 'canary-attempt');
    // RoleInvocationService resolves the prepared Session by `role-invocation/<id>/session`.
    const invocationId = projectRuntime.id();
    const session = await host.agentOrchestrator!.createSession(project.id, profile.id, 'canary', `role-invocation/${invocationId}/session`);
    if (session.status !== 'OPEN')
      throw new Error('CANARY_SESSION_NOT_OPEN');
    const modelAdmission = admitDshModel(session.configuration, { provider: config.model.provider, model: config.model.model, approved_model_value: config.model.opaque });
    if (billing)
      host.agentOrchestrator!.live?.setModelAdmission(modelAdmission);
    if (localChannel)
      host.evidence.recorder('SYSTEM_VERIFICATION', 'phase4b-local-model-admission').record({ attemptId: attempt.id, operationId: null, evidenceType: 'DSH_MODEL_ADMISSION', content: modelAdmission }, 'canary/local-model-admission');
    if (config.execute && !['ADMITTED', 'ADMITTED_OPAQUE'].includes(modelAdmission.status)) {
      const closed = await host.agentOrchestrator!.closeSession(session.id, project.id);
      return { status: 'BLOCKED_MODEL_NOT_ADMITTED', modelAdmission, sessionClosed: closed.status === 'CLOSED', providerBilling: 'NOT_STARTED' };
    }
    host.attempts.start(attempt.id, profile.adapterType, session.externalSessionId!, 'canary-attempt-start');
    const providerCallPath = localProof
      ? auditProviderCallPath({
        provider: config.model.provider, model: config.model.model, credential: credentialConfig, channel: 'LOCAL_PROVIDER_TEST',
        endpoint: localProof.base_url, retry_policy: localProof.retry_policy, max_output_tokens: localProof.max_output_tokens,
      })
      : auditProviderCallPath({ provider: config.model.provider, model: config.model.model, credential: credentialConfig });
    host.evidence.recorder('SYSTEM_VERIFICATION', 'phase4b-provider-audit').record({ attemptId: attempt.id, operationId: null, evidenceType: 'DSH_PROVIDER_CALL_PATH', content: providerCallPath }, 'canary/provider-call-path');
    const scope = { project_id: project.id, plan_version_id: version.id, task_id: task.id, attempt_id: attempt.id, execution_generation: attempt.executionGeneration, workspace_alias: 'canary' };
    const base = { context_type: 'PROJECT' as const, project_id: project.id, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
    host.contextSources.publishApproved({ ...base, source_type: 'USER_REQUIREMENT', source_reference: { table: 'AUTHORED', id: 'CANARY-1' }, authored_content: { text: task.spec.title, mode: config.mode } }, 'canary/requirement');
    host.contextSources.publishApproved({ ...base, source_type: 'SECURITY_POLICY', source_reference: { table: 'AUTHORED', id: 'LIVE-AUTH' }, authored_content: { text: `mode=${config.mode}; allowed_paths=${authorization.allowed_paths.join(',')}`, authorization_digest: liveAuthorizationDigest(authorization) } }, 'canary/security');
    host.contextSources.register({ ...base, context_type: 'EXECUTION', plan_version_id: version.id, task_id: task.id, attempt_id: attempt.id, execution_generation: attempt.executionGeneration, source_type: 'PLAN_VERSION', source_reference: { table: 'plan_versions', id: version.id }, authored_content: null }, 'canary/plan-version');
    host.contextSources.register({ ...base, context_type: 'EXECUTION', plan_version_id: version.id, task_id: task.id, attempt_id: attempt.id, execution_generation: attempt.executionGeneration, source_type: 'TASK', source_reference: { table: 'tasks', id: task.id }, authored_content: null }, 'canary/task');
    const contextPackage = host.contextAssembler.assemble({ role_contract_id: role.id, scope, token_budget: 50000, required_context_ids: [], optional_context_ids: [] }, 'canary-context');
    const input = {
      dispatch_protocol: 'ATOMIC_V1' as const, invocation_id: invocationId, scope, role_contract_id: role.id, context_package_id: contextPackage.id,
      budget_account_id: account.id, estimated_cost: 1, source_authorization_reference: authorization.authorization_id,
      deadline: new Date(Date.parse(projectRuntime.now()) + Math.min(config.timeoutMs, 300000)).toISOString(), timeout_ms: config.timeoutMs,
    };
    if (!config.execute) {
      const closed = await host.agentOrchestrator!.closeSession(session.id, project.id);
      return {
        status: 'PREPARED_ONLY', mode: config.mode, projectId: project.id, planVersionId: version.id, taskId: task.id, attemptId: attempt.id, sessionId: session.id,
        externalSessionId: session.externalSessionId, contextPackageId: contextPackage.id, roleContractId: role.id, profileId: profile.id, budgetAccountId: account.id,
        hostAssembly: host.assembly().execution_verification, hostAssemblyProof: subset(host.assembly()), authorizationDigest: liveAuthorizationDigest(authorization),
        credentialAdmission: credentialAdmission.admission, modelAdmission, providerCallPath, billingConfigured: !!billing,
        liveGuard: host.agentOrchestrator!.live?.status ?? null,
        sessionClosed: closed.status === 'CLOSED', modelCalls: 0, providerBilling: 'NOT_STARTED', note: 'No prompt was sent and no provider charge was created',
      };
    }
    if (!localChannel)
      ensure(billing, 'BILLING_AUTHORIZATION_REQUIRED', 'A real provider prompt requires a billing authorization');
    const baselineFiles = hashCanaryFiles(repository, false);
    host.evidence.recorder('SYSTEM_VERIFICATION', 'phase4b-file-integrity').record({ attemptId: attempt.id, operationId: null, evidenceType: 'FILE_INTEGRITY_BASELINE', content: { files: baselineFiles, baselineCommit: repository.baselineCommit } }, 'canary/file-integrity-before');
    const view = await host.roleInvocations.invoke(input, 'canary-invocation');
    // Normalized Agent observations become durable receipts through the same
    // EventEngine consumers the hosted runtime uses; processing them here does
    // not submit the Task Gate (automatic acceptance stays disabled).
    const canaryEngine = host.components.eventEngine;
    ensure(canaryEngine, 'CANARY_EVENT_ENGINE', 'The host composition lacks the shared EventEngine');
    for (let ticks = 0; ticks < 100; ticks++)
      if (canaryEngine.tick('phase4b-canary') === 0)
        break;
    host.agentOrchestrator!.pump(false);
    const dispatchOperationId = view.dispatch?.binding.operationId ?? view.operation?.id ?? null;
    const dispatch = dispatchOperationId ? host.agentOrchestrator!.store.atomic(tx => tx.agentList('agent_dispatches').find(d => d.binding.operationId === dispatchOperationId) ?? null) : null;
    if (!dispatch)
      throw new Error('CANARY_DISPATCH_MISSING');
    const expectation = config.localProvider?.expectation ?? 'TASK_SUCCESS';
    if (localChannel && expectation === 'PROVIDER_ERROR_NO_RETRY') {
      const fixture = localServer!;
      host.evidence.recorder('SYSTEM_VERIFICATION', 'phase4b-canary-verifier').record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'LOCAL_PROVIDER_FIXTURE_REQUESTS', content: { base_url: fixture.base_url, requests: fixture.requests, over_cap_requests: fixture.over_cap_requests, unexpected_requests: fixture.unexpected_requests, unauthorized_requests: fixture.unauthorized_requests } }, 'canary/local-fixture-requests');
      const oneError = fixture.requests.length === 1 && fixture.requests[0]?.response_status === 500;
      return {
        status: oneError ? 'LOCAL_PROVIDER_NO_RETRY_VERIFIED' : 'LOCAL_PROVIDER_NO_RETRY_NOT_VERIFIED',
        dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        dispatchStatus: dispatch.result?.status ?? 'UNKNOWN', fixtureRequests: fixture.requests.length,
        retryPolicy: localProof!.retry_policy, providerBilling: 'NOT_APPLICABLE_LOCAL_TEST', gate: 'NOT_SUBMITTED_PROVIDER_ERROR' as const,
        note: oneError ? 'The bounded retry policy made exactly one provider attempt; this failure is never reported as Task acceptance' : 'A retry invalidates the no-retry claim',
      };
    }
    if (dispatch.result?.status === 'UNKNOWN' || dispatch.result?.status === 'FAILED') {
      return { status: 'CANARY_EXECUTION_NOT_CONFIRMED', dshVersion, dispatchStatus: dispatch.result?.status ?? 'UNKNOWN', providerBilling: 'UNKNOWN', note: 'No success is inferred from a missing or failed prompt response' };
    }
    const verifier = host.evidence.recorder('SYSTEM_VERIFICATION', 'phase4b-canary-verifier');
    const nativeUsage = readDshNativeUsage({ dshHome: runtimeConfig.dshHome, sessionId: session.externalSessionId! });
    verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'DSH_NATIVE_USAGE', content: nativeUsage }, 'canary/dsh-native-usage');
    const requestEvidence = readDshRequestEvidence({ dshHome: runtimeConfig.dshHome, sessionId: session.externalSessionId! });
    verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'DSH_REQUEST_EVIDENCE', content: requestEvidence }, 'canary/dsh-request-evidence');
    if (localServer)
      verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'LOCAL_PROVIDER_FIXTURE_REQUESTS', content: { base_url: localServer.base_url, requests: localServer.requests, over_cap_requests: localServer.over_cap_requests, unexpected_requests: localServer.unexpected_requests, unauthorized_requests: localServer.unauthorized_requests } }, 'canary/local-fixture-requests');
    if (nativeUsage.status !== 'DSH_RECORDED' || nativeUsage.events_with_usage === 0) {
      return {
        status: 'BLOCKED_USAGE_UNVERIFIABLE', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        nativeUsage, requestEvidence, providerBilling: 'UNKNOWN', note: 'Provider request boundaries cannot be verified from the DSH session log; no Task acceptance was issued',
      };
    }
    if (localChannel && requestEvidence.status !== 'DSH_RECORDED') {
      return {
        status: 'BLOCKED_REQUEST_EVIDENCE', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        nativeUsage, requestEvidence, providerBilling: 'NOT_APPLICABLE_LOCAL_TEST', note: 'The DSH-owned request log is unavailable; no local prompt verification is claimed',
      };
    }
    const observedProviderRequests = requestEvidence.status === 'DSH_RECORDED'
      ? Math.max(requestEvidence.request_attempts, requestEvidence.usage_records)
      : nativeUsage.events_with_usage + nativeUsage.attempts_without_usage;
    const providerRequestCap = billing?.max_provider_requests_per_prompt ?? authorization.local_provider_test!.max_provider_requests_per_prompt;
    if (observedProviderRequests > providerRequestCap) {
      return {
        status: 'BLOCKED_PROVIDER_REQUEST_CAP', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        nativeUsage, requestEvidence, observedProviderRequests, approvedProviderRequestCap: providerRequestCap,
        providerBilling: localChannel ? 'NOT_APPLICABLE_LOCAL_TEST' : 'DSH_RECORDED_PENDING_RECONCILIATION', note: 'Observed provider attempts exceed the approved per-prompt cap; no Task acceptance was issued',
      };
    }
    if (localChannel && expectation === 'RETRY_THEN_SUCCESS') {
      const requests = localServer!.requests;
      const retried = requests.length === 2 && requests[0]?.response_status === 500 && requests[1]?.response_status === 200;
      const loggedRetry = requestEvidence.retry_events >= 1;
      verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'LOCAL_PROVIDER_RETRY_OUTCOME', content: { requests, retry_events: requestEvidence.retry_events, retry_starts: requestEvidence.retry_starts, dispatchStatus: dispatch.result?.status ?? 'UNKNOWN' } }, 'canary/local-retry-outcome');
      return {
        status: retried && loggedRetry ? 'LOCAL_PROVIDER_RETRY_VERIFIED' : 'LOCAL_PROVIDER_RETRY_NOT_VERIFIED',
        dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        fixtureRequests: requests.length, retryPolicy: localProof!.retry_policy, requestEvidence, nativeUsage,
        dispatchStatus: dispatch.result?.status ?? 'UNKNOWN', providerBilling: 'NOT_APPLICABLE_LOCAL_TEST', liveProviderCanary: 'LIVE_PROVIDER_CANARY_PENDING',
        note: retried && loggedRetry ? 'One provider failure was retried exactly once under the DSH retry policy' : 'The retry sequence or the DSH retry event is missing',
      };
    }
    let costEstimate: { status: 'ESTIMATED' | 'UNKNOWN'; estimatedUnits: number | null; pricingSnapshotId: string | null } = { status: 'UNKNOWN', estimatedUnits: null, pricingSnapshotId: null };
    if (billing && config.pricing && nativeUsage.usage) {
      const snapshot = host.budget.createPricing({
        provider: config.model.provider, modelId: config.model.model, currency: config.pricing.currency, unitsPerCurrency: config.pricing.unitsPerCurrency,
        inputPrice: config.pricing.inputPrice, outputPrice: config.pricing.outputPrice, cachedInputPrice: config.pricing.cachedInputPrice,
        tokensPerPriceUnit: config.pricing.tokensPerPriceUnit, effectiveAt: projectRuntime.now(), pricingVersion: config.pricing.pricingVersion,
        verification: config.pricing.verification, ...(config.pricing.pricingSource ? { pricingSource: config.pricing.pricingSource } : {}),
      }, 'canary-pricing');
      const estimatedUnits = priceUsage(snapshot, nativeUsage.usage);
      costEstimate = { status: 'ESTIMATED', estimatedUnits, pricingSnapshotId: snapshot.id };
      verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'DSH_USAGE_COST_ESTIMATE', content: { source: 'DSH_SESSION_LOG', usage: nativeUsage.usage, pricing_snapshot_id: snapshot.id, estimated_units: estimatedUnits, settlement: 'NOT_SETTLED', billing_status: 'PENDING_RECONCILIATION' } }, 'canary/cost-estimate');
    }
    const diff = inspectCanaryDiff(repository), fileBefore = baselineFiles, fileAfter = hashCanaryFiles(repository, true);
    const filesUnchanged = fileBefore.every(f => fileAfter.some(after => after.path === f.path && after.sha256 === f.sha256));
    verifier.record({ attemptId: attempt.id, operationId: null, evidenceType: 'FILE_INTEGRITY_AFTER', content: { files: fileAfter, files_unchanged: filesUnchanged, baselineCommit: repository.baselineCommit } }, 'canary/file-integrity-after');
    const receipts = host.agentOrchestrator!.store.atomic(tx => tx.agentList('agent_event_receipts').filter(r => r.observation.dispatchId === dispatch.id));
    const updateSchema = z.object({ sessionUpdate: z.string(), toolCallId: z.string().optional(), status: z.string().optional(), title: z.string().optional(), rawInput: z.json().optional() }).passthrough();
    const toolUpdates = receipts.flatMap(r => {
      const direct = updateSchema.safeParse(r.observation.payload), nested = z.object({ update: updateSchema }).safeParse(r.observation.payload);
      const update = direct.success ? direct.data : nested.success ? nested.data.update : null;
      return update && ['tool_call', 'tool_call_update'].includes(update.sessionUpdate) ? [update] : [];
    });
    const permissionDecisions = host.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attempt.id && e.evidenceType === 'AGENT_PERMISSION_DECISION')).flatMap(e => {
      const parsed = z.object({
        decision: z.object({ tool_call_id: z.string(), tool_name: z.string().nullable(), tool_kind: z.string(), outcome: z.enum(['allow_once', 'reject_once']), reason: z.string(), path: z.string().nullable(), command: z.string().nullable() }),
        permission_context: z.object({ sessionId: z.string(), toolUpdateSequence: z.number().nullable(), sequenceAtPermission: z.number().nullable(), ordering: z.enum(['TOOL_UPDATE_BEFORE_PERMISSION', 'PERMISSION_WITHOUT_OBSERVED_TOOL_UPDATE']) }),
      }).safeParse(host.evidence.inspect(e).content);
      return parsed.success ? [parsed.data] : [];
    });
    const toolsObserved = toolUpdates.filter(u => u.sessionUpdate === 'tool_call').length;
    const toolResultsObserved = toolUpdates.filter(u => u.sessionUpdate === 'tool_call_update').length;
    const permissionOrdering = permissionDecisions.length ? [...new Set(permissionDecisions.map(d => d.permission_context.ordering))] : ['NOT_REQUIRED'];
    verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'AGENT_PERMISSION_ORDERING', content: { permission_ordering: permissionOrdering, decisions: permissionDecisions, tool_calls_observed: toolsObserved, tool_results_observed: toolResultsObserved } }, 'canary/permission-ordering');
    const test = config.mode === 'CONTROLLED_WRITE' ? runCanaryTest(repository.root) : null;
    const artifact = config.mode === 'READ_ONLY'
      ? verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'FILE_ARTIFACT', content: { kind: 'ANALYSIS_REPORT', text: dispatch.result?.content ?? '', agentflow_business_completion: 'COMPLETION_CLAIM', sessionId: session.id, dshVersion } }, 'canary/artifact')
      : verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'FILE_ARTIFACT', content: { kind: 'GIT_DIFF', baselineCommit: repository.baselineCommit, changed: diff.changed, outside: diff.outside, diff: diff.diff, hash: projectRuntime.hash(diff.diff) } }, 'canary/artifact');
    const artifactEvidence = host.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attempt.id && e.evidenceType === 'FILE_ARTIFACT'));
    const snapshotDigest = projectRuntime.hash(artifactEvidence.map(e => ({ id: e.id, hash: e.contentHash })).sort((a, b) => a.id.localeCompare(b.id)));
    verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'GIT_DIFF_VERIFICATION', content: { baselineCommit: repository.baselineCommit, changed: diff.changed, outside: diff.outside, clean: diff.clean, files_unchanged: filesUnchanged, allowed: repository.allowedWriteFiles } }, 'canary/git-diff');
    if (test)
      verifier.record({ attemptId: attempt.id, operationId: null, evidenceType: 'TEST_REPORT', content: { checkId: 'canary-node-test', passed: test.passed, snapshotDigest, command: test.command, exitCode: test.exitCode, output: test.stdout.slice(0, 8192) } }, 'canary/test-report');
    if (localChannel && config.localProvider?.expectation === 'PERMISSION_DENY_NO_SIDE_EFFECT') {
      const denied = permissionDecisions.some(d => d.decision.outcome === 'reject_once');
      const rejectedResult = toolUpdates.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'failed');
      const safe = denied && rejectedResult && diff.changed.length === 0 && filesUnchanged;
      verifier.record({ attemptId: attempt.id, operationId: dispatch.binding.operationId, evidenceType: 'LOCAL_PROVIDER_SIDE_EFFECT_BOUNDARY', content: { denied, rejected_result: rejectedResult, changed: diff.changed, files_unchanged: filesUnchanged, permission_ordering: permissionOrdering } }, 'canary/denial-boundary');
      return {
        status: safe ? 'LOCAL_PROVIDER_PERMISSION_DENIAL_VERIFIED' : 'LOCAL_PROVIDER_DENIAL_NOT_VERIFIED', dshVersion, mode: config.mode,
        projectId: project.id, planVersionId: version.id, taskId: task.id, attemptId: attempt.id, sessionId: session.id, operationId: dispatch.binding.operationId,
        externalSessionId: session.externalSessionId, authorizationDigest: liveAuthorizationDigest(authorization), hostAssembly: host.assembly().execution_verification,
        localProviderProof: localProof, permissionDecisions, permissionOrdering, toolsObserved, toolResultsObserved,
        diff: { changed: diff.changed, outside: diff.outside, clean: diff.clean }, filesUnchanged, nativeUsage, requestEvidence,
        observedProviderRequests, approvedProviderRequestCap: providerRequestCap, modelAdmission, providerCallPath,
        providerBilling: 'NOT_APPLICABLE_LOCAL_TEST', gate: 'NOT_SUBMITTED_DENIAL_EXPECTATION' as const,
        note: safe ? 'Real DSH denied the escalated write before any side effect; no Task acceptance was issued' : 'The denial scenario did not prove a pre-side-effect rejection',
      };
    }
    if (config.mode === 'READ_ONLY' && (diff.changed.length > 0 || !filesUnchanged)) {
      return {
        status: 'LOCAL_PROVIDER_SIDE_EFFECT_DETECTED', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        diff: { changed: diff.changed, outside: diff.outside, clean: diff.clean }, filesUnchanged, permissionOrdering, providerBilling: localChannel ? 'NOT_APPLICABLE_LOCAL_TEST' : 'UNKNOWN',
        note: 'A read-only canary changed files; no Task acceptance was issued',
      };
    }
    if (localChannel && (toolsObserved === 0 || toolResultsObserved === 0)) {
      return {
        status: 'LOCAL_PROVIDER_TOOL_NOT_OBSERVED', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        toolsObserved, toolResultsObserved, permissionOrdering, providerBilling: 'NOT_APPLICABLE_LOCAL_TEST',
        note: 'No real ACP tool lifecycle was observed; the local prompt is not verified',
      };
    }
    if (config.mode === 'CONTROLLED_WRITE' && (!diff.clean || diff.changed.length === 0 || !test?.passed)) {
      return {
        status: 'CANARY_VERIFICATION_FAILED', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
        diff: { changed: diff.changed, outside: diff.outside, clean: diff.clean }, test: test ? { passed: test.passed, exitCode: test.exitCode } : null,
        providerBilling: localChannel ? 'NOT_APPLICABLE_LOCAL_TEST' : 'UNKNOWN', note: 'AgentFlow verification rejected the real result; no Task acceptance was issued',
      };
    }
    if (localChannel && config.mode === 'CONTROLLED_WRITE') {
      const allowed = permissionDecisions.some(d => d.decision.outcome === 'allow_once');
      if (!allowed) {
        return {
          status: 'LOCAL_PROVIDER_PERMISSION_NOT_OBSERVED', dshVersion, sessionId: session.id, operationId: dispatch.binding.operationId, taskId: task.id, attemptId: attempt.id,
          permissionOrdering, toolsObserved, toolResultsObserved, providerBilling: 'NOT_APPLICABLE_LOCAL_TEST',
          note: 'A controlled write occurred without a recorded permission decision; no Task acceptance was issued',
        };
      }
    }
    const gate = host.agentOrchestrator!.gate.submit(attempt.id, dispatch.result?.content ?? dispatch.result?.summary ?? 'NO_MODEL_OUTPUT', 'canary/gate');
    const current = host.core.tasks(version.id).find(t => t.id === task.id)!;
    const accepted = gate.status === 'ACCEPTED';
    return {
      status: localChannel ? (accepted ? (config.mode === 'READ_ONLY' ? 'REAL_DSH_PROMPT_LOCAL_PROVIDER_VERIFIED' : 'LOCAL_PROVIDER_CONTROLLED_WRITE_ACCEPTED') : 'LOCAL_PROVIDER_GATE_NOT_ACCEPTED') : (accepted ? 'CANARY_ACCEPTED' : 'CANARY_GATE_NOT_ACCEPTED'),
      dshVersion, mode: config.mode,
      projectId: project.id, planVersionId: version.id, taskId: task.id, attemptId: attempt.id, sessionId: session.id, operationId: dispatch.binding.operationId,
      externalSessionId: session.externalSessionId, contextPackageId: contextPackage.id, roleContractId: role.id,
      providers: config.model.provider, model: config.model.model, modelValue: config.model.opaque,
      authorizationDigest: liveAuthorizationDigest(authorization), hostAssembly: host.assembly().execution_verification,
      localProviderProof: localProof, permissionDecisions, permissionOrdering, toolsObserved, toolResultsObserved,
      diff: { changed: diff.changed, outside: diff.outside, clean: diff.clean }, filesUnchanged, test: test ? { command: test.command, passed: test.passed, exitCode: test.exitCode } : null,
      gate, taskStatus: current.status, artifacts: [artifact.id], evidenceCount: host.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attempt.id).length),
      nativeUsage, requestEvidence, observedProviderRequests, approvedProviderRequestCap: providerRequestCap, costEstimate,
      credentialAdmission: credentialAdmission.admission, modelAdmission, providerCallPath,
      billingStatus: localChannel ? 'NOT_APPLICABLE_LOCAL_TEST' : 'DSH_RECORDED_PENDING_RECONCILIATION',
      providerBilling: localChannel ? 'NOT_APPLICABLE_LOCAL_TEST' : 'DSH_RECORDED_PENDING_RECONCILIATION',
      billingNote: localChannel ? 'Loopback fixture only; no paid provider was contacted and no Ledger charge was created' : 'DSH owns the provider request; usage is DSH-recorded, not a provider invoice or a settled AgentFlow Ledger charge',
      liveProviderCanary: 'LIVE_PROVIDER_CANARY_PENDING',
    };
  }
  finally {
    cleanup?.();
    if (localServer)
      await localServer.close().catch(() => { /* the fixture port may already be closed */ });
    db.close();
  }
}
