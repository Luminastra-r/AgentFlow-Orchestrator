import { z } from 'zod';
import { ACCOUNTED_TOKEN_KEYS, readStandardUsage, totalMatches } from '../../domain/usage.js';
import type { Usage } from '../../domain/execution/models.js';

export const EgressProtocol = z.enum(['openai-completions', 'anthropic-messages']);
export type EgressProtocol = z.infer<typeof EgressProtocol>;

export interface EgressIdentity { readonly project_id: string; readonly plan_version_id: string; readonly task_id: string; readonly attempt_id: string }
export interface EgressRequestInfo { readonly model: string | null; readonly stream: boolean; readonly maxOutputTokens: number | null }
export interface EgressObservation {
  readonly usage: Usage | null;
  readonly rawUsage: Record<string, unknown> | null;
  readonly completionId: string | null;
  readonly headerRequestId: string | null;
  readonly streamError: string | null;
}
export class EgressProtocolError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'EgressProtocolError'; }
}

const obj = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const num = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const IdentitySchema = z.strictObject({ project_id: z.string(), plan_version_id: z.string(), task_id: z.string(), attempt_id: z.string() });

/** Locate the Host-authored real-context envelope anywhere in the request body.
 * The envelope is AgentFlow's own text; the model cannot rewrite an earlier
 * user message, and a request without it is still bound by the active dispatch. */
export function findEgressIdentity(body: unknown, depth = 0): EgressIdentity | null {
  if (depth > 8) return null;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.length > 1048576 || !trimmed.startsWith('{') || !trimmed.includes('agentflow-real-context-v1')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const record = obj(parsed);
      if (record.protocol !== 'agentflow-real-context-v1') return null;
      const identity = IdentitySchema.safeParse(record.identity);
      return identity.success ? identity.data : null;
    } catch { return null; }
  }
  if (Array.isArray(body)) { for (const item of body) { const found = findEgressIdentity(item, depth + 1); if (found) return found; } return null; }
  if (body !== null && typeof body === 'object') { for (const value of Object.values(body as Record<string, unknown>)) { const found = findEgressIdentity(value, depth + 1); if (found) return found; } }
  return null;
}

/** Strictly normalized provider usage. Any inconsistency yields null (UNKNOWN)
 * rather than a silently smaller bill. */
export function normalizeEgressUsage(raw: unknown): Usage | null {
  const usage = obj(raw), standard = readStandardUsage(usage);
  // OpenAI-compatible providers may omit cached_tokens entirely; that is zero
  // cached input, not an unknown bill. An explicitly malformed value still refuses.
  const hasCached = obj(usage.prompt_tokens_details).cached_tokens !== undefined ||
    usage.cached_tokens !== undefined || usage.prompt_cache_hit_tokens !== undefined;
  const cached = standard.cached ?? (hasCached ? null : 0);
  if (usage.input_tokens !== undefined && usage.input_tokens !== standard.input) return null;
  if (usage.output_tokens !== undefined && usage.output_tokens !== standard.output) return null;
  if (standard.input === null || standard.output === null || cached === null || cached > standard.input) return null;
  if (!totalMatches(standard)) return null;
  const unexpected = Object.entries(usage).filter(([key, value]) => key.endsWith('_tokens') && !ACCOUNTED_TOKEN_KEYS.has(key) && num(value) !== null && num(value) !== 0);
  if (unexpected.length) return null;
  return { inputTokens: standard.input, outputTokens: standard.output, cachedTokens: cached };
}

export interface EgressObserver {
  onHeaders(headers: Headers): void;
  onBodyChunk(text: string): void;
  onJson(body: unknown): void;
  result(): EgressObservation;
}

export interface EgressProtocolAdapter {
  readonly protocol: EgressProtocol;
  readonly apiPath: string;
  requestInfo(body: unknown): EgressRequestInfo;
  createObserver(): EgressObserver;
  authorizationHeaders(secret: string): Record<string, string>;
}

class SseCollector {
  private usage: Usage | null = null; private raw: Record<string, unknown> | null = null;
  private completionId: string | null = null; private error: string | null = null; private buffer = '';
  private headerRequestId: string | null = null;
  headers(headers: Headers) { this.headerRequestId = requestIdFromHeaders(headers); }
  requestId() { return this.headerRequestId; }
  chunk(text: string) {
    this.buffer = `${this.buffer}${text}`.replace(/\r\n/g, '\n');
    if (this.buffer.length > 1048576) { this.buffer = ''; this.error = 'SSE frame exceeds bound'; return; }
    let boundary: number;
    while ((boundary = this.buffer.indexOf('\n\n')) >= 0) {
      const frame = this.buffer.slice(0, boundary); this.buffer = this.buffer.slice(boundary + 2);
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      try { const parsed: unknown = JSON.parse(data); this.observe(parsed); }
      catch { this.error = this.error ?? 'Unparseable SSE payload'; }
    }
  }
  json(body: unknown) { this.observe(body); }
  private observe(value: unknown) {
    const body = obj(value);
    if (body.error || body.type === 'error') this.error = this.error ?? 'Provider reported a stream error';
    if (typeof body.id === 'string') this.completionId = body.id.slice(0, 256);
    if (body.type === 'message_start') { const message = obj(body.message); if (typeof message.id === 'string') this.completionId = message.id.slice(0, 256); if (message.usage != null) this.recordAnthropic(message.usage); }
    if (body.type === 'message_delta' && body.usage != null) this.recordAnthropic(body.usage);
    // OpenAI chunks have no top-level `type`; Anthropic usage is already merged above.
    if (!body.type && body.usage != null) this.recordOpenAI(body.usage);
  }
  private recordOpenAI(raw: unknown) {
    this.raw = obj(raw);
    const normalized = normalizeEgressUsage(raw);
    if (normalized) this.usage = normalized;
  }
  private recordAnthropic(raw: unknown) {
    const usage = obj(raw), base = obj(this.raw);
    this.raw = { ...base, ...usage };
  }
  anthropicUsage(): Usage | null {
    const raw = this.raw; if (!raw) return null;
    const input = num(raw.input_tokens), output = num(raw.output_tokens), cacheRead = num(raw.cache_read_input_tokens) ?? 0, cacheWrite = num(raw.cache_creation_input_tokens) ?? 0;
    if (input === null || output === null) return null;
    return { inputTokens: input + cacheRead + cacheWrite, outputTokens: output, cachedTokens: cacheRead + cacheWrite };
  }
  observation(protocol: EgressProtocol): EgressObservation {
    return { usage: protocol === 'anthropic-messages' ? this.anthropicUsage() : this.usage, rawUsage: this.raw, completionId: this.completionId, headerRequestId: this.headerRequestId, streamError: this.error };
  }
  requestIdFromHeaders() { return this.headerRequestId; }
}
function requestIdFromHeaders(headers: Headers): string | null {
  for (const name of ['x-request-id', 'request-id', 'x-ms-request-id', 'openai-request-id']) {
    const value = headers.get(name); if (value) return value.slice(0, 256);
  }
  return null;
}

/** OpenAI-compatible Chat Completions over the standard `{baseURL}/chat/completions`. */
export class OpenAIChatEgressAdapter implements EgressProtocolAdapter {
  readonly protocol = 'openai-completions' as const;
  readonly apiPath = '/v1/chat/completions';
  requestInfo(body: unknown): EgressRequestInfo {
    const record = obj(body);
    if (typeof record.model !== 'string' || !record.model) throw new EgressProtocolError('EGRESS_MODEL_MISSING', 'OpenAI request has no model');
    const max = num(record.max_tokens) ?? num(record.max_completion_tokens);
    return { model: record.model, stream: record.stream === true, maxOutputTokens: max };
  }
  createObserver(): EgressObserver { const collector = new SseCollector(); return { onHeaders: h => collector.headers(h), onBodyChunk: t => collector.chunk(t), onJson: b => collector.json(b), result: () => collector.observation('openai-completions') }; }
  authorizationHeaders(secret: string) { return { Authorization: `Bearer ${secret}` }; }
}

/** Anthropic-compatible Messages over the standard `{baseURL}/v1/messages` shape. */
export class AnthropicMessagesEgressAdapter implements EgressProtocolAdapter {
  readonly protocol = 'anthropic-messages' as const;
  readonly apiPath = '/anthropic/v1/messages';
  requestInfo(body: unknown): EgressRequestInfo {
    const record = obj(body);
    if (typeof record.model !== 'string' || !record.model) throw new EgressProtocolError('EGRESS_MODEL_MISSING', 'Anthropic request has no model');
    return { model: record.model, stream: record.stream === true, maxOutputTokens: num(record.max_tokens) };
  }
  createObserver(): EgressObserver {
    const collector = new SseCollector();
    return { onHeaders: h => collector.headers(h), onBodyChunk: t => collector.chunk(t), onJson: b => collector.json(b), result: () => collector.observation('anthropic-messages') };
  }
  authorizationHeaders(secret: string) { return { 'x-api-key': secret, 'anthropic-version': '2023-06-01' }; }
}

export function egressAdapter(protocol: EgressProtocol): EgressProtocolAdapter {
  return protocol === 'anthropic-messages' ? new AnthropicMessagesEgressAdapter() : new OpenAIChatEgressAdapter();
}
