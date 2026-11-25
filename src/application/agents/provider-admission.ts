import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { load } from 'js-yaml';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { DshCredentialConfigSchema, admitDshCredential, type CredentialAdmission, type DshCredentialConfig } from '../../domain/agents/provider-admission.js';
import type { DshRuntimeConfig } from '../../infrastructure/adapters/deepseek-harness/runtime.js';

interface LoaderPatch { id?: unknown; name?: unknown; config?: unknown }

function patches(runtime: DshRuntimeConfig): LoaderPatch[] {
  if (!runtime.patchPath)
    return [];
  ensure(isAbsolute(runtime.patchPath), 'DSH_PATCH_PATH', 'DSH patch overlay must be absolute');
  const parsed: unknown = load(readFileSync(runtime.patchPath, 'utf8'));
  ensure(Array.isArray(parsed), 'DSH_PATCH_FORMAT', 'DSH patch overlay must be a top-level array');
  return parsed.map(entry => {
    ensure(entry !== null && typeof entry === 'object' && !Array.isArray(entry), 'DSH_PATCH_FORMAT', 'DSH patch entry must be an object');
    return entry as LoaderPatch;
  });
}

function acpProvider(runtime: DshRuntimeConfig): string | undefined {
  for (const patch of patches(runtime)) {
    if (patch.id === 'acp' && patch.config && typeof patch.config === 'object' && !Array.isArray(patch.config)) {
      const provider = (patch.config as Record<string, unknown>).provider;
      if (typeof provider === 'string')
        return provider;
    }
  }
  return undefined;
}

function apiKeyEnvironment(runtime: DshRuntimeConfig, providerRoute: string): string | undefined {
  const rows = patches(runtime);
  // The shared DeepSeek transport owns the official route.
  if (providerRoute === 'deepseek-official') {
    for (const patch of rows) {
      const isApiKeyPlugin = patch.id === 'llm-deepseek' || patch.name === '@deepseek-ai/dsh-llm-deepseek-api-key';
      if (isApiKeyPlugin && patch.config && typeof patch.config === 'object' && !Array.isArray(patch.config)) {
        const name = (patch.config as Record<string, unknown>).apiKeyEnv;
        if (typeof name === 'string')
          return name;
      }
    }
  }
  // The pi-ai multi-provider route owns any other selected provider.
  for (const patch of rows) {
    if (patch.id !== 'llm-pi-ai' && patch.name !== '@deepseek-ai/dsh-llm-pi-ai')
      continue;
    if (!patch.config || typeof patch.config !== 'object' || Array.isArray(patch.config))
      continue;
    const providers = (patch.config as Record<string, unknown>).providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers))
      continue;
    const profile = (providers as Record<string, unknown>)[providerRoute];
    if (!profile || typeof profile !== 'object' || Array.isArray(profile))
      continue;
    const name = (profile as Record<string, unknown>).apiKeyEnv;
    if (typeof name === 'string')
      return name;
  }
  return undefined;
}

export interface RuntimeCredentialAdmission {
  admission: CredentialAdmission;
  /** Present only for an API-key route that can be injected into the child environment. */
  env?: { name: string; value: string };
  /** The DSH provider route that the isolated profile will actually bind. */
  provider_route: string | null;
}

/** Binds the declared credential route to the actual isolated DSH patch/config. */
export function admitCredentialForRuntime(input: { runtime: DshRuntimeConfig; credential: unknown; env: Readonly<Record<string, string | undefined>> }): RuntimeCredentialAdmission {
  const credential = DshCredentialConfigSchema.parse(input.credential);
  const admission = admitDshCredential(credential, input.env, input.runtime.dshHome);
  const providerRoute = acpProvider(input.runtime) ?? 'deepseek-official';
  if (credential.route === 'API_KEY_ENV') {
    const configured = apiKeyEnvironment(input.runtime, providerRoute) ?? 'DEEPSEEK_API_KEY';
    if (configured !== credential.reference || admission.status === 'ROUTE_MISMATCH')
      return { admission: { ...admission, status: 'ROUTE_MISMATCH', detail: `DSH route ${providerRoute} resolves apiKeyEnv ${configured}, not the declared reference` }, provider_route: providerRoute };
    if (admission.status !== 'PRESENT')
      return { admission, provider_route: providerRoute };
    return { admission, env: { name: credential.reference, value: input.env[credential.reference]! }, provider_route: providerRoute };
  }
  const configured = acpProvider(input.runtime);
  if (configured !== 'deepseek-account')
    return { admission: { ...admission, status: 'ROUTE_MISMATCH', detail: `DSH ACP provider is ${configured ?? 'deepseek-official (default)'}, not deepseek-account` }, provider_route: configured ?? null };
  return { admission, provider_route: configured };
}

export const ProviderCallPathAuditSchema = z.strictObject({
  initiator: z.literal('DSH_LLM_TRANSPORT'),
  gateway: z.literal('BYPASSED'),
  provider: z.string().min(1),
  model: z.string().min(1),
  credential_route: z.string().min(1),
  credential_reference: z.string().min(1),
  retry_owner: z.literal('DSH'),
  max_output_control: z.literal('DSH_MODEL_DEFAULT'),
  usage_source: z.literal('DSH_SESSION_LOG'),
  provider_request_id: z.literal('UNAVAILABLE'),
  child_model_calls_possible: z.literal(true),
  execution_channel: z.enum(['PAID_PROVIDER', 'LOCAL_PROVIDER_TEST']),
  endpoint: z.string().nullable(),
  retry_policy: z.strictObject({ mode: z.literal('normal'), max_retries: z.number().int().min(0) }).nullable(),
  max_output_tokens: z.number().int().positive().nullable(),
});
export type ProviderCallPathAudit = z.infer<typeof ProviderCallPathAuditSchema>;

/** The audited topology: DSH owns the provider call; AgentFlow does not pretend it is the gateway. */
export function auditProviderCallPath(input: { provider: string; model: string; credential: DshCredentialConfig; channel?: 'PAID_PROVIDER' | 'LOCAL_PROVIDER_TEST'; endpoint?: string | null; retry_policy?: { mode: 'normal'; max_retries: number } | null; max_output_tokens?: number | null }): ProviderCallPathAudit {
  const channel = input.channel ?? 'PAID_PROVIDER';
  return {
    initiator: 'DSH_LLM_TRANSPORT',
    gateway: 'BYPASSED',
    provider: input.provider,
    model: input.model,
    credential_route: channel === 'LOCAL_PROVIDER_TEST' ? 'LOOPBACK_TEST' : input.credential.route,
    credential_reference: channel === 'LOCAL_PROVIDER_TEST' ? 'AGENTFLOW_LOCAL_TEST_KEY' : input.credential.reference,
    retry_owner: 'DSH',
    max_output_control: 'DSH_MODEL_DEFAULT',
    usage_source: 'DSH_SESSION_LOG',
    provider_request_id: 'UNAVAILABLE',
    child_model_calls_possible: true,
    execution_channel: channel,
    endpoint: input.endpoint ?? null,
    retry_policy: input.retry_policy ?? null,
    max_output_tokens: input.max_output_tokens ?? null,
  };
}
