import { isAbsolute, relative, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { Id, Key, Text, Utc } from '../models.js';

export const DshCredentialRoute = z.enum(['API_KEY_ENV', 'DSH_ACCOUNT']);
export type DshCredentialRoute = z.infer<typeof DshCredentialRoute>;

/** A protected reference, never a credential value. */
export const DshCredentialConfigSchema = z.strictObject({
  route: DshCredentialRoute,
  /** API key environment name, or a human account-state reference id. */
  reference: Key,
  /** Required for DSH_ACCOUNT: an absolute file/directory inside the isolated DSH home. */
  account_state_reference: z.string().min(1).optional(),
  /** Human attestation that the isolated account is signed in; never inferred from a browser. */
  account_login_attested: z.boolean().default(false),
});
export type DshCredentialConfig = z.infer<typeof DshCredentialConfigSchema>;

export const CredentialAdmissionSchema = z.strictObject({
  route: DshCredentialRoute,
  reference: Key,
  status: z.enum(['PRESENT', 'MISSING', 'INVALID', 'ROUTE_MISMATCH', 'ACCOUNT_REFERENCE_PRESENT', 'ACCOUNT_REFERENCE_MISSING', 'ACCOUNT_ATTESTED_UNVERIFIED']),
  source: z.enum(['PROCESS_ENV', 'ISOLATED_ACCOUNT_STATE', 'NONE']),
  detail: Text,
});
export type CredentialAdmission = z.infer<typeof CredentialAdmissionSchema>;

/** The exact paid-execution authority; a credential alone never authorizes a prompt. */
export const DshBillingAuthorizationSchema = z.strictObject({
  authorization_id: Key,
  project_id: Id,
  provider: Text,
  model: Text,
  approved_model_value: Text,
  credential_route: DshCredentialRoute,
  credential_reference: Key,
  max_live_calls: z.number().int().min(1).max(100000),
  /** Best-effort per-prompt cap; DSH may issue retries or tool-follow-up model steps. */
  max_provider_requests_per_prompt: z.number().int().min(1).max(100),
  max_prompt_bytes: z.number().int().min(1).max(262144),
  max_estimated_units: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  external_account_limit_reference: Text,
  /** Paid execution stays fail-closed until a human attests an external account hard limit. */
  budget_enforcement: z.enum(['UNATTESTED', 'EXTERNAL_ACCOUNT_LIMIT_ATTESTED']).default('UNATTESTED'),
  budget_enforcement_reference: Text.optional(),
  approved_by: Text,
  expires_at: Utc,
});
export type DshBillingAuthorization = z.infer<typeof DshBillingAuthorizationSchema>;

/** The only credential reference and non-secret marker a loopback fixture may receive. */
export const LOCAL_TEST_CREDENTIAL_ENV = 'AGENTFLOW_LOCAL_TEST_KEY';
export const LOCAL_TEST_CREDENTIAL_VALUE = 'agentflow-local-test-not-a-secret';

/** Facts read from the actual isolated ACP overlay; never asserted from an approval alone. */
export const LocalProviderProofSchema = z.strictObject({
  channel: z.literal('LOCAL_PROVIDER_TEST'),
  base_url: z.string().min(1),
  provider: Text,
  model: Text,
  credential_reference: z.literal(LOCAL_TEST_CREDENTIAL_ENV),
  patch_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  permission_mode: z.literal('read-only'),
  retry_policy: z.strictObject({ mode: z.literal('normal'), max_retries: z.number().int().min(0).max(1) }),
  max_output_tokens: z.number().int().positive(),
  model_catalog: z.array(z.strictObject({ id: Text, max_tokens: z.number().int().positive() })).min(1),
  disabled_tools: z.array(Key).min(1),
  egress_gateway_base_url: z.string().min(1).optional(),
  egress_gateway_run_header: Key.optional(),
});
export type LocalProviderProof = z.infer<typeof LocalProviderProofSchema>;

/** Actual free-tier overlay facts. The endpoint/model/credential are read from
 * the installed patch, never from the authorization alone. */
export const FreeProviderProofSchema = z.strictObject({
  channel: z.literal('FREE_PROVIDER_TEST'),
  base_url: z.string().min(1),
  provider: Text,
  model: Text,
  credential_reference: Key,
  patch_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  permission_mode: z.literal('read-only'),
  retry_policy: z.strictObject({ mode: z.literal('normal'), max_retries: z.number().int().min(0).max(1) }),
  max_output_tokens: z.number().int().positive(),
  model_catalog: z.array(z.strictObject({ id: Text, max_tokens: z.number().int().positive() })).min(1),
  disabled_tools: z.array(Key).min(1),
  egress_gateway_base_url: z.string().min(1).optional(),
  egress_gateway_run_header: Key.optional(),
});
export type FreeProviderProof = z.infer<typeof FreeProviderProofSchema>;

export const DshModelAdmissionSchema = z.strictObject({
  status: z.enum(['ADMITTED', 'ADMITTED_OPAQUE', 'NOT_ADVERTISED', 'PROVIDER_MODEL_MISMATCH']),
  requested_model_value: Text,
  advertised_values: z.array(Text).max(64),
  provider: Text,
  model: Text,
  source: z.literal('ACP_SESSION_CONFIG'),
});
export type DshModelAdmission = z.infer<typeof DshModelAdmissionSchema>;

/** Provider-reported token accounting recovered from the DSH-owned native session log. */
export const DshNativeUsageSchema = z.strictObject({
  status: z.enum(['DSH_RECORDED', 'NOT_FOUND', 'UNREADABLE', 'UNSUPPORTED_FORMAT']),
  source: z.literal('DSH_SESSION_LOG'),
  session_id: Text,
  file: Text.nullable(),
  events_with_usage: z.number().int().nonnegative(),
  attempts_without_usage: z.number().int().nonnegative(),
  raw: z.strictObject({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().nullable(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
  }).nullable(),
  usage: z.strictObject({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), cachedTokens: z.number().int().nonnegative() }).nullable(),
  provider_request_id: z.null(),
  limitations: z.array(Text),
  detail: Text,
});
export type DshNativeUsage = z.infer<typeof DshNativeUsageSchema>;

function ensureAdmission(condition: unknown, code: string, message: string): asserts condition {
  if (!condition)
    throw Object.assign(new Error(message), { name: 'AdmissionError', code });
}

export function validateDshBillingAuthorization(raw: unknown, now: string) {
  const authorization = DshBillingAuthorizationSchema.parse(raw);
  ensureAdmission(authorization.expires_at > now, 'BILLING_AUTHORIZATION_EXPIRED', 'Billing authorization has expired');
  ensureAdmission(authorization.max_estimated_units >= 1, 'BILLING_AUTHORIZATION_BUDGET', 'Estimated unit cap must be positive');
  return authorization;
}

export function admitDshCredential(raw: unknown, env: Readonly<Record<string, string | undefined>>, dshHome: string): CredentialAdmission {
  const config = DshCredentialConfigSchema.parse(raw);
  if (config.route === 'API_KEY_ENV') {
    ensureAdmission(/^[A-Z_][A-Z0-9_]{0,63}$/.test(config.reference), 'CREDENTIAL_REFERENCE', 'API key reference must be an environment variable name');
    const value = env[config.reference];
    if (!value)
      return { route: config.route, reference: config.reference, status: 'MISSING', source: 'NONE', detail: 'API key environment variable is not set' };
    if (value.length > 4096 || /[\0\r\n]/.test(value))
      return { route: config.route, reference: config.reference, status: 'INVALID', source: 'PROCESS_ENV', detail: 'API key environment value is malformed' };
    return { route: config.route, reference: config.reference, status: 'PRESENT', source: 'PROCESS_ENV', detail: 'API key environment variable is present' };
  }
  ensureAdmission(config.account_state_reference && isAbsolute(config.account_state_reference), 'CREDENTIAL_REFERENCE', 'DSH account state reference must be an absolute path');
  ensureAdmission(within(dshHome, config.account_state_reference!), 'CREDENTIAL_REFERENCE', 'DSH account state reference must stay inside the isolated DSH home');
  if (!existsSync(config.account_state_reference!))
    return { route: config.route, reference: config.reference, status: 'ACCOUNT_REFERENCE_MISSING', source: 'NONE', detail: 'Declared isolated account state reference does not exist' };
  if (!config.account_login_attested)
    return { route: config.route, reference: config.reference, status: 'ACCOUNT_REFERENCE_PRESENT', source: 'ISOLATED_ACCOUNT_STATE', detail: 'Account state exists but no human sign-in attestation was supplied' };
  return { route: config.route, reference: config.reference, status: 'ACCOUNT_ATTESTED_UNVERIFIED', source: 'ISOLATED_ACCOUNT_STATE', detail: 'Isolated account state exists and a human sign-in attestation was supplied; the server session is not independently verified without a model request' };
}

export function admitDshModel(configuration: unknown, approved: { provider: string; model: string; approved_model_value: string }): DshModelAdmission {
  const values: string[] = [];
  const visit = (items: unknown[]) => {
    for (const item of items) {
      const parsed = z.object({ value: z.string().optional(), options: z.array(z.unknown()).optional() }).safeParse(item);
      if (!parsed.success)
        continue;
      if (parsed.data.value)
        values.push(parsed.data.value);
      if (parsed.data.options)
        visit(parsed.data.options);
    }
  };
  const parsed = z.object({ configOptions: z.array(z.object({ id: z.string(), category: z.string().optional(), options: z.array(z.unknown()).optional() })).optional() }).safeParse(configuration);
  if (parsed.success) {
    const model = parsed.data.configOptions?.find(o => o.category === 'model' || o.id === 'model');
    if (model?.options)
      visit(model.options);
  }
  const requested = approved.approved_model_value, advertised = [...new Set(values)];
  if (!advertised.includes(requested))
    return { status: 'NOT_ADVERTISED', requested_model_value: requested, advertised_values: advertised, provider: approved.provider, model: approved.model, source: 'ACP_SESSION_CONFIG' };
  let decoded: { provider: string; model: string } | null = null;
  try {
    const value = JSON.parse(requested) as unknown;
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string')
      decoded = { provider: value[0], model: value[1] };
  }
  catch { /* opaque */ }
  if (decoded && (decoded.provider !== approved.provider || decoded.model !== approved.model))
    return { status: 'PROVIDER_MODEL_MISMATCH', requested_model_value: requested, advertised_values: advertised, provider: approved.provider, model: approved.model, source: 'ACP_SESSION_CONFIG' };
  return { status: decoded ? 'ADMITTED' : 'ADMITTED_OPAQUE', requested_model_value: requested, advertised_values: advertised, provider: approved.provider, model: approved.model, source: 'ACP_SESSION_CONFIG' };
}

function within(root: string, path: string) {
  ensureAdmission(isAbsolute(root) && isAbsolute(path), 'CREDENTIAL_REFERENCE', 'Paths must be absolute');
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
