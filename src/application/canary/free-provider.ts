import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { dump, load } from 'js-yaml';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { FreeProviderProofSchema, LOCAL_TEST_CREDENTIAL_ENV, type FreeProviderProof } from '../../domain/agents/provider-admission.js';

/** DSH composition rows disabled for a public free-tier route. */
export const FREE_PROVIDER_DISABLED_TOOL_ROWS = [
  'tool-web', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow',
  'tool-pwsh', 'tool-bash', 'tool-jobs', 'jobs', 'tool-skill', 'tool-working-directory',
] as const;

export interface FreeProviderPatchInput {
  readonly patchPath: string;
  /** ACP route name; it is also the approved provider label. */
  readonly route: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly credentialEnv: string;
  readonly standingPermissionMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  /** Approved output ceiling for this channel; 4096 unless the Host explicitly
   * raises it for a verbose reasoning model on an approved run. */
  readonly maxOutputTokensCap?: number;
  readonly retryMaxAttempts?: number;
  /** When present, DSH points at the AgentFlow egress gateway instead of the provider. */
  readonly overlayBaseUrl?: string;
  readonly overlayApiKeyEnv?: string;
  readonly overlayHeaders?: Readonly<Record<string, string>>;
  readonly overlayRunHeader?: string;
  readonly egressGatewayBaseUrl?: string;
  /** Optional tool-fs row override. Native apply_patch stays off unless the
   * approved Task explicitly opts into update-only patches. */
  readonly toolFs?: { readonly applyPatch?: boolean; readonly write?: boolean };
  /** Enables the shipped read-before-mutation policy so a stale read cannot be
   * patched after another writer changed the file. */
  readonly fsObservationPolicy?: boolean;
}

function httpsBaseUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw Object.assign(new Error('Free provider base URL is not a URL'), { code: 'FREE_PROVIDER_ENDPOINT' }); }
  ensure(parsed.protocol === 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash, 'FREE_PROVIDER_ENDPOINT', 'Free provider base URL must be plain public HTTPS');
  return value.replace(/\/+$/, '');
}

/**
 * Writes the project-local ACP overlay that routes `llm-pi-ai` to a free
 * OpenAI-compatible provider. No credential value is written here and web,
 * subagent, workflow and shell rows stay disabled.
 */
export function writeFreeProviderPatch(input: FreeProviderPatchInput): FreeProviderProof {
  ensure(isAbsolute(input.patchPath), 'FREE_PROVIDER_PATCH', 'Free provider patch path must be absolute');
  const baseUrl = httpsBaseUrl(input.baseUrl);
  const overlayBaseUrl = input.overlayBaseUrl ?? baseUrl, overlayApiKeyEnv = input.overlayApiKeyEnv ?? input.credentialEnv;
  if (input.overlayBaseUrl) {
    const url = new URL(input.overlayBaseUrl);
    ensure(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password && !url.search && !url.hash, 'FREE_PROVIDER_PATCH', 'Egress overlay must be a loopback HTTP base URL');
    ensure(input.overlayApiKeyEnv && input.overlayRunHeader, 'FREE_PROVIDER_PATCH', 'Egress overlay requires its own credential and run header');
    ensure(Object.keys(input.overlayHeaders ?? {}).includes(input.overlayRunHeader), 'FREE_PROVIDER_PATCH', 'Egress overlay headers must include the run association header');
  }
  ensure(/^[A-Z_][A-Z0-9_]{0,63}$/.test(input.credentialEnv) && input.credentialEnv !== LOCAL_TEST_CREDENTIAL_ENV, 'FREE_PROVIDER_CREDENTIAL', 'Free provider credential must be its own environment reference');
  ensure(input.standingPermissionMode === 'read-only', 'FREE_PROVIDER_PERMISSION', 'Free provider proof requires the read-only standing sandbox so writes request approval');
  const retries = input.retryMaxAttempts ?? 0, maxOutput = input.maxOutputTokens ?? 1024, context = input.contextWindow ?? 32768, name = input.displayName ?? `${input.route} ${input.model}`;
  const cap = input.maxOutputTokensCap ?? 4096;
  ensure(Number.isInteger(cap) && cap > 0 && cap <= 65536, 'FREE_PROVIDER_LIMIT', 'Free provider output cap must be bounded');
  ensure(Number.isInteger(retries) && retries >= 0 && retries <= 1, 'FREE_PROVIDER_RETRY', 'Free provider retry bound must be 0 or 1');
  ensure(Number.isSafeInteger(maxOutput) && maxOutput > 0 && maxOutput <= cap, 'FREE_PROVIDER_LIMIT', `Free provider output cap must be bounded to ${cap} tokens`);
  ensure(Number.isSafeInteger(context) && context > 0 && context <= 65536, 'FREE_PROVIDER_LIMIT', 'Free provider context window must be bounded');
  mkdirSync(dirname(input.patchPath), { recursive: true });
  const patch = [
    { id: 'acp', config: { provider: input.route, model: input.model } },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          [input.route]: {
            displayName: name,
            apiKeyEnv: overlayApiKeyEnv,
            api: 'openai-completions',
            baseURL: overlayBaseUrl,
            models: [{ id: input.model, name, contextWindow: context, maxTokens: maxOutput, input: ['text'], reasoningEfforts: false }],
            retryPolicy: { mode: 'normal', maxRetries: retries },
            ...(input.overlayHeaders ? { headers: input.overlayHeaders } : {}),
            compat: { maxTokensField: 'max_tokens', supportsStore: false, supportsStrictMode: false, supportsUsageInStreaming: true },
          },
        },
      },
    },
    ...FREE_PROVIDER_DISABLED_TOOL_ROWS.map(id => ({ id, disabled: true })),
    ...(input.toolFs ? [{ id: 'tool-fs', config: { ...input.toolFs } }] : []),
    ...(input.fsObservationPolicy ? [{ id: 'fs-observation-policy', disabled: false }] : []),
  ];
  writeFileSync(input.patchPath, dump(patch, { noRefs: true, lineWidth: 120 }), 'utf8');
  return inspectFreeProviderPatch(input);
}

/** Reads the actual overlay bytes and proves the ACP route, free credential,
 * HTTPS endpoint, bounded retry/output, and disabled risky tools. */
export function inspectFreeProviderPatch(input: Pick<FreeProviderPatchInput, 'patchPath' | 'route' | 'model' | 'baseUrl' | 'credentialEnv' | 'standingPermissionMode' | 'overlayBaseUrl' | 'overlayApiKeyEnv' | 'overlayRunHeader' | 'maxOutputTokensCap' | 'toolFs' | 'fsObservationPolicy'>): FreeProviderProof {
  ensure(isAbsolute(input.patchPath), 'FREE_PROVIDER_PATCH', 'Free provider inspection requires an absolute patch path');
  ensure(input.standingPermissionMode === 'read-only', 'FREE_PROVIDER_PERMISSION', 'Free provider proof requires the read-only standing sandbox so writes request approval');
  const bytes = readFileSync(input.patchPath), parsed: unknown = load(bytes.toString('utf8'));
  ensure(Array.isArray(parsed), 'FREE_PROVIDER_PATCH', 'Free provider patch must be a top-level array');
  let acp: { provider?: unknown; model?: unknown } | undefined, ai: Record<string, unknown> | undefined;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (row.id === 'acp' && row.config && typeof row.config === 'object' && !Array.isArray(row.config)) acp = row.config as { provider?: unknown; model?: unknown };
    if (row.id === 'llm-pi-ai' && row.config && typeof row.config === 'object' && !Array.isArray(row.config)) ai = row.config as Record<string, unknown>;
  }
  ensure(acp?.provider === input.route && acp.model === input.model, 'FREE_PROVIDER_PATCH', 'ACP route must select the approved free provider/model');
  ensure(ai, 'FREE_PROVIDER_PATCH', 'Free provider patch lacks the llm-pi-ai row');
  const providers = z.record(z.string(), z.record(z.string(), z.unknown())).parse(ai.providers ?? {});
  const route = providers[input.route];
  ensure(route, 'FREE_PROVIDER_PATCH', `Free provider route ${input.route} is missing`);
  const rawEndpoint = z.string().parse(route.baseURL).replace(/\/+$/, '');
  let baseUrl: string;
  if (input.overlayBaseUrl) {
    ensure(rawEndpoint === input.overlayBaseUrl.replace(/\/+$/, ''), 'FREE_PROVIDER_PATCH', 'Egress overlay endpoint differs from the approved loopback gateway');
    ensure(route.apiKeyEnv === input.overlayApiKeyEnv, 'FREE_PROVIDER_PATCH', 'Egress overlay credential differs from the gateway credential reference');
    const headers = z.record(z.string(), z.string()).parse(route.headers ?? {});
    ensure(input.overlayRunHeader && headers[input.overlayRunHeader] && headers[input.overlayRunHeader]!.length <= 256, 'FREE_PROVIDER_PATCH', 'Egress overlay is missing its run association header');
    baseUrl = httpsBaseUrl(input.baseUrl);
  }
  else {
    baseUrl = httpsBaseUrl(rawEndpoint);
    ensure(baseUrl === httpsBaseUrl(input.baseUrl), 'FREE_PROVIDER_PATCH', 'Overlay endpoint differs from the approved free endpoint');
    ensure(route.apiKeyEnv === input.credentialEnv, 'FREE_PROVIDER_PATCH', 'Overlay credential environment differs from the approved reference');
  }
  ensure(route.api === 'openai-completions', 'FREE_PROVIDER_PATCH', 'Free provider must use the openai-completions API');
  const retry = z.object({ mode: z.literal('normal'), maxRetries: z.number().int().min(0).max(1) }).strict().safeParse(route.retryPolicy);
  ensure(retry.success, 'FREE_PROVIDER_PATCH', 'Free provider retry policy must be normal with at most one retry');
  const models = z.array(z.object({ id: z.string(), maxTokens: z.number().int().positive().max(input.maxOutputTokensCap ?? 4096) }).passthrough()).safeParse(route.models);
  ensure(models.success && models.data.length === 1 && models.data[0]!.id === input.model, 'FREE_PROVIDER_PATCH', 'Free provider catalog must contain exactly the approved model with a bounded output cap');
  const disabled = new Set((parsed as unknown[]).flatMap(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    return row.disabled === true && typeof row.id === 'string' ? [row.id] : [];
  }));
  ensure(FREE_PROVIDER_DISABLED_TOOL_ROWS.every(id => disabled.has(id)), 'FREE_PROVIDER_PATCH', 'Free provider patch must disable web, subagent, workflow, shell and skill tool rows');
  if (input.toolFs) {
    const row = (parsed as unknown[]).find(entry => entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as Record<string, unknown>).id === 'tool-fs') as Record<string, unknown> | undefined;
    const config = row?.config && typeof row.config === 'object' && !Array.isArray(row.config) ? row.config as Record<string, unknown> : null;
    ensure(config, 'FREE_PROVIDER_PATCH', 'Free provider tool-fs override is missing');
    for (const [key, value] of Object.entries(input.toolFs))
      ensure(config![key] === value, 'FREE_PROVIDER_PATCH', `Free provider tool-fs ${key} differs from the approved value`);
  }
  if (input.fsObservationPolicy) {
    const row = (parsed as unknown[]).find(entry => entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as Record<string, unknown>).id === 'fs-observation-policy') as Record<string, unknown> | undefined;
    ensure(row?.disabled === false, 'FREE_PROVIDER_PATCH', 'Free provider read-before-mutation policy is not enabled');
  }
  return FreeProviderProofSchema.parse({
    channel: 'FREE_PROVIDER_TEST',
    base_url: baseUrl,
    provider: input.route,
    model: input.model,
    credential_reference: input.overlayApiKeyEnv ?? input.credentialEnv,
    patch_sha256: createHash('sha256').update(bytes).digest('hex'),
    permission_mode: 'read-only',
    retry_policy: { mode: 'normal', max_retries: retry.data.maxRetries },
    max_output_tokens: models.data[0]!.maxTokens,
    model_catalog: [{ id: input.model, max_tokens: models.data[0]!.maxTokens }],
    disabled_tools: [...FREE_PROVIDER_DISABLED_TOOL_ROWS],
    ...(input.overlayBaseUrl ? { egress_gateway_base_url: input.overlayBaseUrl, egress_gateway_run_header: input.overlayRunHeader } : {}),
  });
}
