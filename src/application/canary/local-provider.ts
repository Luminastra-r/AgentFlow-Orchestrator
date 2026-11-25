import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, dirname } from 'node:path';
import { dump, load } from 'js-yaml';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { LocalProviderProofSchema, LOCAL_TEST_CREDENTIAL_ENV, LOCAL_TEST_CREDENTIAL_VALUE, type LocalProviderProof } from '../../domain/agents/provider-admission.js';
import type { DshRuntimeConfig } from '../../infrastructure/adapters/deepseek-harness/runtime.js';

/**
 * One deterministic response the loopback Messages endpoint serves. It is a
 * test fixture, never a provider adapter and never a forwarded public request.
 */
export const LocalModelStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().min(1).max(8192) }),
  z.strictObject({
    kind: z.literal('tool'),
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    input: z.record(z.string(), z.json()),
    text: z.string().max(4096).optional(),
  }),
  z.strictObject({
    kind: z.literal('http_error'),
    status: z.number().int().min(400).max(599),
    error_type: z.string().min(1).max(128),
    message: z.string().min(1).max(512),
  }),
  z.strictObject({ kind: z.literal('stream_error'), error_type: z.string().min(1).max(128), message: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('connection_reset') }),
]);
export type LocalModelStep = z.infer<typeof LocalModelStepSchema>;

export interface LocalProviderRequest {
  index: number;
  path: string;
  api_key_matches: boolean;
  model: string | null;
  max_tokens: number | null;
  stream: boolean;
  message_count: number;
  tool_result_count: number;
  tool_names: string[];
  step_kind: string | null;
  response_status: number | null;
}

export interface LocalProviderServer {
  /** Loopback Messages root; DSH appends `/v1/messages`. */
  base_url: string;
  requests: LocalProviderRequest[];
  over_cap_requests: number;
  unexpected_requests: number;
  unauthorized_requests: number;
  close(): Promise<void>;
}

interface StepUsage {
  inputTokens: number;
  outputTokens: number;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;

function sse(res: ServerResponse, event: Record<string, unknown> & { type: string }) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function usageFor(index: number): StepUsage {
  return { inputTokens: 100 + index * 10, outputTokens: 20 + index * 5 };
}

function toolResultCount(value: unknown): number {
  if (Array.isArray(value))
    return value.reduce<number>((sum, entry) => sum + toolResultCount(entry), 0);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (record.type === 'tool_result' ? 1 : 0) + Object.entries(record).reduce<number>((sum, [key, entry]) => sum + (key === 'type' ? 0 : toolResultCount(entry)), 0);
  }
  return 0;
}

function serveText(res: ServerResponse, text: string, usage: StepUsage) {
  sse(res, { type: 'message_start', message: { id: `msg_local_${usage.inputTokens}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.inputTokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  sse(res, { type: 'content_block_stop', index: 0 });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.outputTokens } });
  sse(res, { type: 'message_stop' });
  res.end();
}

function serveTool(res: ServerResponse, step: { name: string; input: Record<string, z.core.util.JSONType>; text?: string | undefined }, index: number, usage: StepUsage) {
  const toolId = `toolu_local_${index + 1}`;
  sse(res, { type: 'message_start', message: { id: `msg_local_${index + 1}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.inputTokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  let block = 0;
  if (step.text) {
    sse(res, { type: 'content_block_start', index: block, content_block: { type: 'text', text: '' } });
    sse(res, { type: 'content_block_delta', index: block, delta: { type: 'text_delta', text: step.text } });
    sse(res, { type: 'content_block_stop', index: block });
    block += 1;
  }
  sse(res, { type: 'content_block_start', index: block, content_block: { type: 'tool_use', id: toolId, name: step.name, input: {} } });
  sse(res, { type: 'content_block_delta', index: block, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } });
  sse(res, { type: 'content_block_stop', index: block });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: usage.outputTokens } });
  sse(res, { type: 'message_stop' });
  res.end();
}

/**
 * Starts a loopback-only deterministic Anthropic Messages endpoint. It refuses
 * any request whose `x-api-key` is not the local test marker, so no real
 * provider credential can be accepted by this fixture.
 */
export function startLocalProviderServer(options: { steps: readonly LocalModelStep[]; maxRequests: number }): Promise<LocalProviderServer> {
  ensure(options.steps.length > 0 && options.steps.length <= 32, 'LOCAL_PROVIDER_STEPS', 'Local provider needs a bounded step script');
  ensure(Number.isInteger(options.maxRequests) && options.maxRequests >= options.steps.length && options.maxRequests <= 64, 'LOCAL_PROVIDER_STEPS', 'Local provider request bound must cover the script');
  const requests: LocalProviderRequest[] = [];
  let overCap = 0, unexpected = 0, unauthorized = 0, server: Server | null = null;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '';
    if (req.method !== 'POST' || path !== '/anthropic/v1/messages') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'Only POST /anthropic/v1/messages exists on the local fixture' } }));
      return;
    }
    const index = requests.length, key = req.headers['x-api-key'];
    if (key !== LOCAL_TEST_CREDENTIAL_VALUE) {
      unauthorized++;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Local fixture accepts only its own non-secret marker' }, usage: usageFor(index) }));
      return;
    }
    let size = 0, rejected = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejected = true;
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Local fixture request exceeds its bound' } }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected)
        return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
      catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Local fixture body is not JSON' } }));
        return;
      }
      const parsed = z.object({ model: z.string().optional(), max_tokens: z.number().optional(), stream: z.boolean().optional(), messages: z.array(z.unknown()).optional(), tools: z.array(z.object({ name: z.string() }).passthrough()).optional() }).passthrough().safeParse(body);
      const data = parsed.success ? parsed.data : { messages: undefined, tools: undefined };
      const step = requests.length < options.steps.length ? options.steps[requests.length] : undefined;
      const record: LocalProviderRequest = {
        index, path,
        api_key_matches: true,
        model: parsed.success && typeof parsed.data.model === 'string' ? parsed.data.model : null,
        max_tokens: parsed.success && typeof parsed.data.max_tokens === 'number' ? parsed.data.max_tokens : null,
        stream: parsed.success ? parsed.data.stream === true : false,
        message_count: data.messages?.length ?? 0,
        tool_result_count: toolResultCount(data.messages),
        tool_names: data.tools?.map(tool => tool.name) ?? [],
        step_kind: step?.kind ?? null,
        response_status: null,
      };
      requests.push(record);
      if (requests.length > options.maxRequests) {
        overCap++;
        record.response_status = 429;
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'Local fixture request cap reached' } }));
        return;
      }
      if (!step) {
        unexpected++;
        record.response_status = 500;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: 'Local fixture script is exhausted' } }));
        return;
      }
      const usage = usageFor(index);
      if (step.kind === 'http_error') {
        record.response_status = step.status;
        res.writeHead(step.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: step.error_type, message: step.message }, usage: { input_tokens: usage.inputTokens, output_tokens: 0 } }));
        return;
      }
      record.response_status = 200;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-request-id': `local-${index + 1}` });
      res.flushHeaders();
      if (step.kind === 'connection_reset') {
        sse(res, { type: 'message_start', message: { id: `msg_local_${index + 1}`, type: 'message', role: 'assistant', usage: { input_tokens: usage.inputTokens, output_tokens: 0 } } });
        res.destroy();
        return;
      }
      if (step.kind === 'stream_error') {
        sse(res, { type: 'message_start', message: { id: `msg_local_${index + 1}`, type: 'message', role: 'assistant', usage: { input_tokens: usage.inputTokens, output_tokens: 0 } } });
        sse(res, { type: 'error', error: { type: step.error_type, message: step.message } });
        res.end();
        return;
      }
      if (step.kind === 'text') {
        serveText(res, step.text, usage);
        return;
      }
      serveTool(res, step, index, usage);
    });
  };
  return new Promise((resolvePromise, reject) => {
    server = createServer(handler);
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server!.address();
      if (!address || typeof address === 'string') {
        server!.close();
        reject(new Error('LOCAL_PROVIDER_LISTEN: no loopback port'));
        return;
      }
      resolvePromise({
        base_url: `http://127.0.0.1:${address.port}/anthropic`,
        requests,
        get over_cap_requests() { return overCap; },
        get unexpected_requests() { return unexpected; },
        get unauthorized_requests() { return unauthorized; },
        close: () => new Promise<void>((done, fail) => server ? server.close(error => error ? fail(error) : done()) : done()),
      });
    });
  });
}

/** Rejects anything that is not a plain HTTP origin on 127.0.0.1. */
export function assertLoopbackBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  }
  catch {
    throw Object.assign(new Error('Local provider base URL is not a URL'), { code: 'LOCAL_PROVIDER_ENDPOINT' });
  }
  ensure(parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.port.length > 0 && !parsed.username && !parsed.password && !parsed.search && !parsed.hash, 'LOCAL_PROVIDER_ENDPOINT', 'Local provider base URL must be plain HTTP on an explicit 127.0.0.1 port');
  return value.replace(/\/+$/, '');
}

/** DSH composition rows this local canary disables; absence is proven from the live request tool list. */
export const LOCAL_DISABLED_TOOL_ROWS = ['tool-web', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow'] as const;

/**
 * Writes the project-local ACP overlay that routes the DeepSeek Messages
 * transport to the loopback fixture. No credential value and no public
 * endpoint is written here.
 */
export function writeLocalProviderPatch(input: { runtime: DshRuntimeConfig; patchPath: string; baseUrl: string; retryMaxAttempts?: number; overlayBaseUrl?: string; overlayHeaders?: Readonly<Record<string, string>>; overlayRunHeader?: string }): LocalProviderProof {
  ensure(isAbsolute(input.patchPath), 'LOCAL_PROVIDER_PATCH', 'Local provider patch path must be absolute');
  const baseUrl = input.overlayBaseUrl ? assertLoopbackBaseUrl(input.overlayBaseUrl) : assertLoopbackBaseUrl(input.baseUrl), retryMaxAttempts = input.retryMaxAttempts ?? 0;
  if (input.overlayBaseUrl && input.overlayRunHeader) ensure(Object.keys(input.overlayHeaders ?? {}).includes(input.overlayRunHeader), 'LOCAL_PROVIDER_PATCH', 'Egress overlay requires its run association header');
  ensure(Number.isInteger(retryMaxAttempts) && retryMaxAttempts >= 0 && retryMaxAttempts <= 1, 'LOCAL_PROVIDER_RETRY', 'Local provider retry bound must be 0 or 1');
  ensure(input.runtime.permissionMode === 'read-only', 'LOCAL_PROVIDER_PERMISSION', 'Local permission proof requires the read-only standing sandbox so a write must request approval');
  mkdirSync(dirname(input.patchPath), { recursive: true });
  const patch = [
    { id: 'acp', config: { provider: 'deepseek-official', model: 'deepseek-flash' } },
    {
      id: 'llm-deepseek',
      config: {
        apiKeyEnv: LOCAL_TEST_CREDENTIAL_ENV,
        baseURL: baseUrl,
        maxTokens: 512,
        thinking: 'disabled',
        reasoningEffort: 'off',
        retryPolicy: { mode: 'normal', maxRetries: retryMaxAttempts },
        ...(input.overlayHeaders ? { headers: input.overlayHeaders } : {}),
        models: [{ id: 'deepseek-flash', name: 'Local deterministic DeepSeek Flash', contextWindow: 65536, maxTokens: 512, inputModalities: ['text'], systemPromptUpdate: 'in-history', toolUpdate: 'addition-only' }],
      },
    },
    ...LOCAL_DISABLED_TOOL_ROWS.map(id => ({ id, disabled: true })),
  ];
  const text = dump(patch, { noRefs: true, lineWidth: 120 });
  writeFileSync(input.patchPath, text, 'utf8');
  return inspectLocalProviderPatch({ ...input.runtime, patchPath: input.patchPath, ...(input.overlayBaseUrl ? { overlayBaseUrl: input.overlayBaseUrl } : {}), ...(input.overlayRunHeader ? { overlayRunHeader: input.overlayRunHeader } : {}) });
}

/** Reads the actual overlay and proves it is loopback-only, retry-free, and locally credentialed. */
export function inspectLocalProviderPatch(runtime: DshRuntimeConfig & { overlayBaseUrl?: string; overlayRunHeader?: string }): LocalProviderProof {
  ensure(runtime.patchPath && isAbsolute(runtime.patchPath), 'LOCAL_PROVIDER_PATCH', 'Local provider inspection requires an absolute patch path');
  const bytes = readFileSync(runtime.patchPath), parsed: unknown = load(bytes.toString('utf8'));
  ensure(Array.isArray(parsed), 'LOCAL_PROVIDER_PATCH', 'Local provider patch must be a top-level array');
  let acp: { provider?: unknown; model?: unknown } | undefined, llm: Record<string, unknown> | undefined;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      continue;
    const row = entry as Record<string, unknown>;
    if (row.id === 'acp' && row.config && typeof row.config === 'object' && !Array.isArray(row.config))
      acp = row.config as { provider?: unknown; model?: unknown };
    if (row.id === 'llm-deepseek' && row.config && typeof row.config === 'object' && !Array.isArray(row.config))
      llm = row.config as Record<string, unknown>;
  }
  ensure(acp?.provider === 'deepseek-official' && acp.model === 'deepseek-flash', 'LOCAL_PROVIDER_PATCH', 'Local provider patch must route ACP to deepseek-official/deepseek-flash');
  ensure(llm, 'LOCAL_PROVIDER_PATCH', 'Local provider patch lacks the llm-deepseek row');
  const disabledRows = new Set((parsed as unknown[]).flatMap(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      return [];
    const row = entry as Record<string, unknown>;
    return row.disabled === true && typeof row.id === 'string' ? [row.id] : [];
  }));
  ensure(LOCAL_DISABLED_TOOL_ROWS.every(id => disabledRows.has(id)), 'LOCAL_PROVIDER_PATCH', 'Local provider patch must disable web, subagent and workflow tool rows');
  const baseUrl = assertLoopbackBaseUrl(z.string().parse(llm.baseURL));
  if (runtime.overlayBaseUrl) {
    const expected = assertLoopbackBaseUrl(runtime.overlayBaseUrl), headers = z.record(z.string(), z.string()).parse(llm.headers ?? {});
    ensure(baseUrl === expected, 'LOCAL_PROVIDER_PATCH', 'Egress overlay endpoint differs from the approved loopback gateway');
    if (runtime.overlayRunHeader) ensure(!!headers[runtime.overlayRunHeader], 'LOCAL_PROVIDER_PATCH', 'Egress overlay is missing its run association header');
  }
  ensure(llm.apiKeyEnv === LOCAL_TEST_CREDENTIAL_ENV, 'LOCAL_PROVIDER_PATCH', `Local provider apiKeyEnv must be ${LOCAL_TEST_CREDENTIAL_ENV}`);
  ensure(llm.thinking === 'disabled' && llm.reasoningEffort === 'off', 'LOCAL_PROVIDER_PATCH', 'Local provider thinking policy must be disabled/off');
  ensure(typeof llm.maxTokens === 'number' && Number.isSafeInteger(llm.maxTokens) && llm.maxTokens > 0 && llm.maxTokens <= 512, 'LOCAL_PROVIDER_PATCH', 'Local provider output cap must be a positive integer no greater than 512');
  const retry = z.object({ mode: z.literal('normal'), maxRetries: z.number().int().min(0).max(1) }).strict().safeParse(llm.retryPolicy);
  ensure(retry.success, 'LOCAL_PROVIDER_PATCH', 'Local provider retry policy must be normal with a bounded retry count');
  const models = z.array(z.object({ id: z.string(), maxTokens: z.number().int().positive().max(512) }).passthrough()).safeParse(llm.models);
  ensure(models.success && models.data.length === 1 && models.data[0]!.id === 'deepseek-flash', 'LOCAL_PROVIDER_PATCH', 'Local provider catalog must contain exactly deepseek-flash with a bounded output cap');
  return LocalProviderProofSchema.parse({
    channel: 'LOCAL_PROVIDER_TEST',
    base_url: baseUrl,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    credential_reference: LOCAL_TEST_CREDENTIAL_ENV,
    patch_sha256: createHash('sha256').update(bytes).digest('hex'),
    permission_mode: 'read-only',
    retry_policy: { mode: 'normal', max_retries: retry.data.maxRetries },
    max_output_tokens: llm.maxTokens,
    model_catalog: [{ id: 'deepseek-flash', max_tokens: models.data[0]!.maxTokens }],
    disabled_tools: [...LOCAL_DISABLED_TOOL_ROWS],
    ...(runtime.overlayBaseUrl && runtime.overlayRunHeader ? { egress_gateway_base_url: baseUrl, egress_gateway_run_header: runtime.overlayRunHeader } : {}),
  });
}
