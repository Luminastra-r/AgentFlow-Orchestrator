import { isAbsolute, resolve, relative } from 'node:path';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import { ensure } from '../../domain/errors.js';
import { liveAuthorizationDigest, parseDshModelValue, validateLiveAuthorization, type LiveDshAuthorization } from '../../domain/agents/live-execution.js';
import { validateDshBillingAuthorization, DshModelAdmissionSchema, LocalProviderProofSchema, FreeProviderProofSchema, LOCAL_TEST_CREDENTIAL_ENV, type CredentialAdmission, type DshBillingAuthorization, type DshModelAdmission, type LocalProviderProof, type FreeProviderProof } from '../../domain/agents/provider-admission.js';
import { createHash } from 'node:crypto';
import type { Runtime } from '../../ports/unit-of-work.js';

/**
 * Durable pre-send guard for real DSH dispatches. It never settles provider
 * billing; it only proves that the exact authorization, model value, workspace
 * and call budget are current before a prompt can leave AgentFlow.
 */
export class DshLiveDispatchGuard {
  readonly provider = 'dsh-agent-live';
  readonly protocol = 'agentflow-real-context-v1' as const;
  readonly digest: string;
  readonly billing?: { authorization: DshBillingAuthorization; credential: CredentialAdmission; model: DshModelAdmission; digest: string };
  readonly localTest?: LocalProviderProof;
  readonly freeTest?: FreeProviderProof;
  constructor(readonly authorization: LiveDshAuthorization, readonly runtime: Runtime, billing?: { authorization: unknown; credential: CredentialAdmission; model: DshModelAdmission }, localProof?: unknown, freeProof?: unknown) {
    validateLiveAuthorization(authorization, runtime.now());
    this.digest = liveAuthorizationDigest(authorization);
    if (authorization.execution_channel === 'LOCAL_PROVIDER_TEST') {
      ensure(authorization.local_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A local test channel requires its loopback provider scope');
      ensure(localProof !== undefined, 'LOCAL_PROVIDER_PROOF_MISSING', 'A local test channel requires the actual overlay proof');
      ensure(freeProof === undefined, 'LIVE_AUTHORIZATION_CHANNEL', 'A free provider proof requires the FREE_PROVIDER_TEST channel');
      const proof = LocalProviderProofSchema.parse(localProof), scope = authorization.local_provider_test;
      ensure(proof.base_url === scope.base_url, 'LOCAL_PROVIDER_PROOF', 'Overlay endpoint differs from the approved loopback endpoint');
      ensure(proof.provider === scope.provider && proof.model === scope.model, 'LOCAL_PROVIDER_PROOF', 'Overlay provider/model differs from the approved local scope');
      ensure(proof.credential_reference === scope.credential_reference && proof.credential_reference === LOCAL_TEST_CREDENTIAL_ENV, 'LOCAL_PROVIDER_PROOF', 'Overlay credential reference differs from the local test marker');
      ensure(proof.patch_sha256 === scope.patch_sha256, 'LOCAL_PROVIDER_PROOF', 'Overlay patch hash differs from the approved local scope');
      ensure(!billing, 'LOCAL_PROVIDER_PROOF', 'A local test channel cannot also carry a paid billing authorization');
      const decoded = parseDshModelValue(authorization.approved_model_value);
      ensure(decoded?.provider === proof.provider && decoded.model === proof.model, 'LOCAL_PROVIDER_PROOF', 'Approved opaque model value does not name the overlay provider/model');
      this.localTest = proof;
    }
    else if (authorization.execution_channel === 'FREE_PROVIDER_TEST') {
      ensure(authorization.free_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A free test channel requires its free provider scope');
      ensure(localProof === undefined, 'LIVE_AUTHORIZATION_CHANNEL', 'A loopback provider proof requires the LOCAL_PROVIDER_TEST channel');
      ensure(freeProof !== undefined, 'FREE_PROVIDER_PROOF_MISSING', 'A free test channel requires the actual overlay proof');
      const proof = FreeProviderProofSchema.parse(freeProof), scope = authorization.free_provider_test;
      ensure(proof.base_url === scope.base_url, 'FREE_PROVIDER_PROOF', 'Overlay endpoint differs from the approved free endpoint');
      ensure(proof.provider === scope.provider && proof.model === scope.model, 'FREE_PROVIDER_PROOF', 'Overlay provider/model differs from the approved free scope');
      ensure(proof.credential_reference === scope.credential_reference, 'FREE_PROVIDER_PROOF', 'Overlay credential reference differs from the approved free scope');
      ensure(proof.patch_sha256 === scope.patch_sha256, 'FREE_PROVIDER_PROOF', 'Overlay patch hash differs from the approved free scope');
      ensure(!billing, 'FREE_PROVIDER_PROOF', 'A free test channel cannot also carry a paid billing authorization');
      const decoded = parseDshModelValue(authorization.approved_model_value);
      ensure(decoded?.provider === proof.provider && decoded.model === proof.model, 'FREE_PROVIDER_PROOF', 'Approved opaque model value does not name the overlay provider/model');
      this.freeTest = proof;
    }
    else {
      ensure(localProof === undefined, 'LIVE_AUTHORIZATION_CHANNEL', 'A loopback provider proof requires the LOCAL_PROVIDER_TEST channel');
      ensure(freeProof === undefined, 'LIVE_AUTHORIZATION_CHANNEL', 'A free provider proof requires the FREE_PROVIDER_TEST channel');
      if (billing) {
        const parsed = validateDshBillingAuthorization(billing.authorization, runtime.now());
        this.billing = { authorization: parsed, credential: billing.credential, model: billing.model, digest: createHash('sha256').update(JSON.stringify({ parsed, credential: billing.credential, model: billing.model })).digest('hex') };
      }
    }
  }
  /** Replaces the provisional ACP model admission after session/new advertises the live catalog. */
  setModelAdmission(model: unknown) {
    // Free and loopback channels prove their model through the overlay patch and
    // the approved opaque value; they carry no billing record to update.
    if (this.localTest || this.freeTest)
      return;
    ensure(this.billing, 'BILLING_AUTHORIZATION_REQUIRED', 'Billing authorization is required before model admission');
    this.billing.model = DshModelAdmissionSchema.parse(model);
    this.billing.digest = createHash('sha256').update(JSON.stringify({ authorization: this.billing.authorization, credential: this.billing.credential, model: this.billing.model })).digest('hex');
  }
  check(input: { projectId: string; workspaceAlias: string; workspaceRoot: string; profileDefaultModel: string | null }) {
    const a = validateLiveAuthorization(this.authorization, this.runtime.now());
    ensure(a.project_id === input.projectId, 'LIVE_AUTHORIZATION_SCOPE', 'Authorization belongs to another project');
    ensure(a.workspace_alias === input.workspaceAlias || !!a.workspace_aliases?.includes(input.workspaceAlias), 'LIVE_AUTHORIZATION_WORKSPACE', 'Authorization belongs to another workspace');
    ensure(isAbsolute(input.workspaceRoot) && a.allowed_paths.some(root => within(root, input.workspaceRoot)), 'LIVE_AUTHORIZATION_PATH', 'Workspace root is outside the authorized paths');
    ensure(input.profileDefaultModel !== null && a.approved_model_value === input.profileDefaultModel, 'LIVE_AUTHORIZATION_MODEL', 'Agent Profile model differs from the approved opaque model value');
    const parsed = parseDshModelValue(a.approved_model_value);
    if (parsed) {
      ensure(parsed.provider === a.approved_provider && parsed.model === a.approved_model, 'LIVE_AUTHORIZATION_MODEL', 'Approved provider/model does not match the opaque model value');
    }
  }
  /** Must run inside the transaction that persists the dispatch/operation seat. */
  authorizeIn(tx: ExecutionTransaction, input: { projectId: string; workspaceAlias: string; workspaceRoot: string; profileDefaultModel: string | null; attemptId: string; promptBytes: number }) {
    this.check(input);
    const attempt = tx.get('task_attempts', input.attemptId);
    ensure(attempt.projectId === input.projectId, 'LIVE_AUTHORIZATION_SCOPE', 'Attempt belongs to another project');
    ensure(Number.isSafeInteger(input.promptBytes) && input.promptBytes > 0 && input.promptBytes <= 262144, 'LIVE_PROMPT_SIZE', 'Prompt size is invalid for live execution');
    const used = tx.list('external_operations').filter(op => {
      if (op.provider !== this.provider || op.operationType !== 'AGENT_DISPATCH')
        return false;
      const owner = op.attemptId !== undefined ? tx.get('task_attempts', op.attemptId) : null;
      return owner?.projectId === input.projectId;
    }).length;
    ensure(used <= this.authorization.max_live_calls, 'LIVE_CALL_BUDGET', `Approved live call limit ${this.authorization.max_live_calls} exhausted`);
    if (this.localTest || this.freeTest)
      return;
    if (!this.billing)
      throw Object.assign(new Error('A real provider prompt requires an explicit billing authorization'), { name: 'AdmissionError', code: 'BILLING_AUTHORIZATION_REQUIRED' });
    const billing = validateDshBillingAuthorization(this.billing.authorization, this.runtime.now());
    ensure(billing.budget_enforcement === 'EXTERNAL_ACCOUNT_LIMIT_ATTESTED' && billing.budget_enforcement_reference, 'BILLING_BUDGET_ENFORCEMENT', 'Paid provider execution requires an attested external account hard limit');
    ensure(billing.project_id === input.projectId, 'BILLING_AUTHORIZATION_SCOPE', 'Billing authorization belongs to another project');
    ensure(billing.provider === this.billing.model.provider && billing.model === this.billing.model.model, 'BILLING_AUTHORIZATION_MODEL', 'Billing provider/model differs from the admitted model');
    ensure(billing.approved_model_value === input.profileDefaultModel, 'BILLING_AUTHORIZATION_MODEL', 'Billing model value differs from the Agent Profile');
    ensure(billing.credential_route === this.billing.credential.route && billing.credential_reference === this.billing.credential.reference, 'BILLING_CREDENTIAL_ROUTE', 'Billing credential reference differs from the admitted credential route');
    ensure(['PRESENT', 'ACCOUNT_ATTESTED_UNVERIFIED'].includes(this.billing.credential.status), 'BILLING_CREDENTIAL_NOT_ADMITTED', `Credential route is not admitted: ${this.billing.credential.status}`);
    ensure(['ADMITTED', 'ADMITTED_OPAQUE'].includes(this.billing.model.status), 'BILLING_MODEL_NOT_ADMITTED', `Model is not admitted: ${this.billing.model.status}`);
    ensure(input.promptBytes <= billing.max_prompt_bytes, 'BILLING_PROMPT_BOUND', 'Prompt exceeds the approved byte bound');
    ensure(used <= billing.max_live_calls, 'BILLING_CALL_BUDGET', `Approved billing call limit ${billing.max_live_calls} exhausted`);
  }
  get status() {
    return {
      verification_status: 'VERIFIED' as const,
      authorization_id: this.authorization.authorization_id,
      authorization_digest: this.digest,
      mode: this.authorization.mode,
      expires_at: this.authorization.expires_at,
      max_live_calls: this.authorization.max_live_calls,
      authorization_source: 'EXPLICIT_HOST_OPTION' as const,
      execution_channel: this.localTest ? 'LOCAL_PROVIDER_TEST' as const : this.freeTest ? 'FREE_PROVIDER_TEST' as const : 'PAID_PROVIDER' as const,
      ...(this.localTest ? {
        local_provider_base_url: this.localTest.base_url,
        local_provider_proof_sha256: this.localTest.patch_sha256,
        local_provider_retry_policy: this.localTest.retry_policy,
        local_provider_max_output_tokens: this.localTest.max_output_tokens,
        max_provider_requests_per_prompt: this.authorization.local_provider_test!.max_provider_requests_per_prompt,
      } : {}),
      ...(this.freeTest ? {
        free_provider_base_url: this.freeTest.base_url,
        free_provider_proof_sha256: this.freeTest.patch_sha256,
        free_provider_retry_policy: this.freeTest.retry_policy,
        free_provider_max_output_tokens: this.freeTest.max_output_tokens,
        free_provider_concurrency_limit: this.authorization.free_provider_test!.concurrency_limit,
        free_tier_attestation_reference: this.authorization.free_provider_test!.free_tier_attestation_reference,
        max_provider_requests_per_prompt: this.authorization.free_provider_test!.max_provider_requests_per_prompt,
      } : {}),
      ...(this.billing ? {
        billing_authorization_id: this.billing.authorization.authorization_id,
        billing_authorization_digest: this.billing.digest,
        billing_provider: this.billing.authorization.provider,
        billing_model: this.billing.authorization.model,
        credential_route: this.billing.credential.route,
        credential_status: this.billing.credential.status,
        model_admission: this.billing.model.status,
        max_provider_requests_per_prompt: this.billing.authorization.max_provider_requests_per_prompt,
      } : {}),
    };
  }
}

function within(root: string, path: string) {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
