import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { listenOnSafePort } from '../../infrastructure/adapters/safe-listen.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { Id, Key, Text } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { BudgetService } from '../execution/budget.js';
import { OperationService } from '../execution/operations.js';
import { EgressProtocol, egressAdapter, findEgressIdentity, type EgressIdentity, type EgressProtocolAdapter } from './egress-protocol.js';
import type { OperationAdapter, OperationRequest, OperationResponse, QueryResponse } from '../../ports/operation-adapter.js';

export const EgressLimitsSchema = z.strictObject({
  maxProviderRequestsPerPrompt: z.number().int().min(1).max(1000),
  maxProviderRequestsPerAttempt: z.number().int().min(1).max(1000),
  maxProviderRequestsPerTask: z.number().int().min(1).max(2000),
  maxProviderRequestsPerRun: z.number().int().min(1).max(4000),
  maxOutputTokensPerRequest: z.number().int().min(1).max(1000000),
  maxTotalTokensPerTask: z.number().int().min(1).max(100000000).optional(),
  maxEstimatedCostPerTask: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  maxTotalEstimatedCostPerRun: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type EgressLimits = z.infer<typeof EgressLimitsSchema>;

export const EgressGatewayConfigSchema = z.strictObject({
  projectId: Id,
  provider: Text,
  model: Text,
  protocol: EgressProtocol,
  /** Exact approved upstream origin, for example `https://api-inference.modelscope.cn`. */
  upstreamOrigin: z.string().min(1),
  allowLoopbackUpstream: z.boolean().default(false),
  credentialEnv: Key,
  pricingSnapshotId: Id,
  limits: EgressLimitsSchema,
  timeoutMs: z.number().int().min(100).max(3600000).default(600000),
  /** Wait for upstream response headers. This is deliberately long enough for
   * real reasoning; it is not a blanket 120s model timeout. */
  firstResponseTimeoutMs: z.number().int().min(100).max(3600000).default(600000),
  /** A streaming response that stops producing bytes for this long is treated
   * as an unknown outcome, not as a completed turn. */
  streamIdleTimeoutMs: z.number().int().min(100).max(3600000).default(180000),
  /** Whole upstream request lifetime. The dispatch lease is derived from it so a
   * live request is never marked UNKNOWN merely because the lease expired first. */
  totalTimeoutMs: z.number().int().min(1000).max(3600000).default(900000),
  maxBodyBytes: z.number().int().min(1024).max(16 * 1024 * 1024).default(8 * 1024 * 1024),
  /** Bounded resend for a definitive provider rejection (429/503). The request
   * was refused before any bill or body, so resending cannot duplicate work. */
  retryMaxAttempts: z.number().int().min(0).max(8).default(0),
  /** Whole budget this gateway may spend waiting out a temporary limit. */
  transientRetryBudgetMs: z.number().int().min(0).max(600000).default(120000),
  /** First backoff step; later steps double, with jitter. */
  retryBaseDelayMs: z.number().int().min(10).max(60000).default(1000),
  /** Minimum spacing between upstream requests. A tool-looping agent can issue
   * dozens of small requests in a few seconds; free tiers reject that burst with
   * `limit_burst_rate`. Zero keeps the previous behaviour. */
  minRequestIntervalMs: z.number().int().min(0).max(60000).default(0),
  /** MONITOR_ONLY keeps observing and settling usage but never stops an
   * approved development run on AgentFlow's own request/token/cost thresholds.
   * The operator-configured Budget Account remains the only monetary bound. */
  budgetPolicy: z.enum(['MONITOR_ONLY', 'LIMIT_ENFORCED']).default('LIMIT_ENFORCED'),
  /** Automation hook: bind a pre-selected loopback port so the DSH overlay can
   * be written before the gateway starts listening. */
  listenPort: z.number().int().min(1024).max(65535).optional(),
  /** Automation hook: a pre-generated high-entropy run credential. */
  credentialToken: z.string().regex(/^egress_[a-f0-9]{48}$/).optional(),
  /** Automation hook: a pre-generated run association token. */
  runToken: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  /** A loopback controlled test without a request-header layer can disable the
   * run header; the per-Attempt credential and envelope remain mandatory. */
  requireRunHeader: z.boolean().default(true),
});
export type EgressGatewayConfig = z.infer<typeof EgressGatewayConfigSchema>;

/** A credential's trusted execution scope. Identity is resolved from this
 * binding, never from model-authored prompt content. */
export const EgressCredentialScopeSchema = z.strictObject({
  projectId: Id,
  planVersionId: Id.optional(),
  taskId: Id.optional(),
  attemptId: Id.optional(),
  dispatchOperationId: Id.optional(),
  executionGeneration: z.number().int().positive().optional(),
});
export type EgressCredentialScope = z.infer<typeof EgressCredentialScopeSchema>;

export interface EgressGatewayDeps {
  readonly kernel: ExecutionKernel;
  readonly evidence: EvidenceService;
  readonly budget: BudgetService;
  /** Optional durable Session attribution for the current Builder dispatch. */
  readonly sessionBinding?: (dispatchOperationId: string) => { agentSessionId: string | null; externalSessionId: string | null } | null;
}

export interface EgressStatus {
  readonly state: 'LISTENING' | 'STOPPED';
  readonly base_url: string | null;
  readonly protocol: EgressProtocol;
  readonly provider: string;
  readonly model: string;
  readonly upstream_origin: string;
  readonly credential_reference: string;
  readonly requests: number;
  readonly rejections: number;
  readonly unknowns: number;
  readonly budget_policy: 'MONITOR_ONLY' | 'LIMIT_ENFORCED';
  readonly run_header_enforced: boolean;
  readonly issued_credentials: number;
  readonly live_requests: number;
  readonly last_rejection: { readonly code: string; readonly message: string; readonly at: string } | null;
  readonly enforcement: Readonly<Record<string, 'PRE_SEND_ENFORCED' | 'POST_EXECUTION_BOUNDED' | 'NOT_ENFORCEABLE' | 'MONITOR_ONLY'>>;
  readonly limits: EgressLimits;
}

/** Operation adapter owned by the gateway. It never sends on its own: the HTTP
 * handler registers one forwarder for the exact operation it is serving. */
export class EgressProxyAdapter implements OperationAdapter {
  readonly id = 'provider-egress';
  readonly provider: string;
  readonly capabilities = { idempotentSubmit: false, query: false } as const;
  readonly securityManagedSend = false;
  private readonly forwarders = new Map<string, () => Promise<OperationResponse>>();
  constructor(provider: string) { this.provider = provider; }
  register(operationId: string, forward: () => Promise<OperationResponse>) {
    ensure(!this.forwarders.has(operationId), 'EGRESS_FORWARD_EXISTS', 'Operation already has a live forwarder');
    this.forwarders.set(operationId, forward);
  }
  discard(operationId: string) { this.forwarders.delete(operationId); }
  async submit(request: OperationRequest): Promise<OperationResponse> {
    const forward = this.forwarders.get(request.operationId);
    ensure(forward, 'EGRESS_FORWARD_MISSING', 'No live forwarder is bound to this operation');
    this.forwarders.delete(request.operationId);
    return forward();
  }
  async query(): Promise<QueryResponse> { return { outcome: 'STILL_UNKNOWN', externalOperationId: null, usage: null, detail: 'A provider egress request has no independent query channel' }; }
  async cancel(): Promise<{ isolated: boolean; detail: string }> { return { isolated: false, detail: 'Egress requests are bound to one live HTTP handler' }; }
  get pending(): number { return this.forwarders.size; }
}

const RequestRecord = z.object({
  request_id: Id, project_id: Id, plan_version_id: Id, task_id: Id, attempt_id: Id, dispatch_operation_id: Id,
  agent_session_id: Text.nullable(), dsh_session_id: Text.nullable(), provider: Text, model: Text,
  request_sequence: z.number().int().positive(), operation_id: Id, reservation_id: Id, pricing_snapshot_id: Id,
  request_bytes: z.number().int().nonnegative(), max_output_tokens: z.number().int().nonnegative(), protocol: Text,
});

interface ForwardMeta {
  failure_phase: string; abort_reason: string | null; transport_code: string | null;
  /** How the provider refused a request, so the Host can defer instead of fail. */
  rate_limit_kind: ProviderRefusalKind; retry_after_ms: number | null; upstream_retries: number;
}
/** Transport errors that prove no HTTP request reached the approved upstream. */
const PRE_SEND_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'ConnectTimeoutError', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
function transportCode(error: unknown): string | null {
  const value = error as { code?: unknown; cause?: { code?: unknown; errors?: readonly { code?: unknown }[] } } | null;
  const nested = value?.cause?.errors?.find(item => typeof item?.code === 'string')?.code;
  for (const candidate of [value?.code, value?.cause?.code, nested]) if (typeof candidate === 'string' && candidate.length <= 80) return candidate;
  return null;
}

export type ProviderRefusalKind = 'NONE' | 'TRANSIENT' | 'QUOTA';

/** A provider refusal is only safe to resend when the request was rejected before
 * any work: 429/503 are definitive rejections with no bill and no body. Within
 * that class, a short rate window is retried, while a quota/billing refusal is
 * reported as such so the Host can defer the Task instead of hammering it. */
export function classifyProviderRefusal(input: { status: number; body?: string | null; retryAfter?: string | null; nowMs: number }): { kind: ProviderRefusalKind; retryAfterMs: number | null; reason: string } {
  if (input.status !== 429 && input.status !== 503) return { kind: 'NONE', retryAfterMs: null, reason: '' };
  const text = (input.body ?? '').slice(0, 4000), lower = text.toLowerCase();
  const quota = /insufficient[_\s-]?quota|quota[_\s-]?(?:exhaust|exceed)|daily[_\s-]?limit|monthly[_\s-]?limit|billing|credit[_\s-]?balance|out of quota|account[_\s-]?limit/.test(lower);
  let retryAfterMs: number | null = null;
  const header = (input.retryAfter ?? '').trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) retryAfterMs = Math.round(seconds * 1000);
    else { const at = Date.parse(header); if (Number.isFinite(at)) retryAfterMs = Math.max(0, at - input.nowMs); }
  }
  if (retryAfterMs === null) {
    const ms = /"retry_after_ms"\s*:\s*(\d+)/.exec(text), sec = /"retry_after"\s*:\s*(\d+)/.exec(text);
    if (ms) retryAfterMs = Number(ms[1]);
    else if (sec) retryAfterMs = Number(sec[1]) * 1000;
  }
  return { kind: quota ? 'QUOTA' : 'TRANSIENT', retryAfterMs, reason: text.replace(/\s+/g, ' ').trim().slice(0, 200) || `HTTP ${input.status}` };
}

/** Host-owned loopback Provider Egress Gateway. Every Builder provider HTTP
 * request is authenticated, bound to the current Attempt/Dispatch, capped,
 * reserved and only then forwarded to the one approved upstream origin. */
export class ProviderEgressGateway {
  private server: Server | null = null;
  private baseUrl: string | null = null;
  private state: 'LISTENING' | 'STOPPED' = 'STOPPED';
  private requests = 0;
  private rejections = 0;
  private unknowns = 0;
  private lastRejection: { code: string; message: string; at: string } | null = null;
  /** Live upstream requests. Every one is abortable so a Host stop, pause or
   * shutdown never leaves an ownerless socket waiting for the 900s Prompt cap. */
  private readonly live = new Map<AbortController, { reason: string | null }>();
  /** Next time an upstream request may leave this gateway. */
  private nextUpstreamAt = 0;
  /** Ephemeral per-scope credentials. Only the SHA-256 of each token is kept. */
  private readonly credentials = new Map<string, { digest: Buffer; scope: EgressCredentialScope; revoked: boolean }>();
  private readonly adapter: EgressProtocolAdapter;
  private readonly proxy: EgressProxyAdapter;
  readonly config: EgressGatewayConfig;
  readonly operations: OperationService;
  readonly credential: string;
  readonly runToken: string;
  constructor(private readonly deps: EgressGatewayDeps, config: z.input<typeof EgressGatewayConfigSchema>) {
    this.config = EgressGatewayConfigSchema.parse(config);
    this.adapter = egressAdapter(this.config.protocol);
    this.proxy = new EgressProxyAdapter(this.config.provider);
    this.operations = new OperationService(deps.kernel, deps.evidence, deps.budget, [this.proxy]);
    const origin = new URL(this.config.upstreamOrigin);
    const loopback = origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname);
    ensure(origin.protocol === 'https:' || (this.config.allowLoopbackUpstream && loopback), 'EGRESS_UPSTREAM', 'Egress upstream must be HTTPS or an explicitly allowed loopback test origin');
    ensure(!origin.username && !origin.password && !origin.search && !origin.hash && (origin.pathname === '/' || origin.pathname === ''), 'EGRESS_UPSTREAM', 'Egress upstream must be a plain origin');
    this.credential = this.config.credentialToken ?? `egress_${randomBytes(24).toString('hex')}`;
    this.runToken = this.config.runToken ?? randomBytes(16).toString('hex');
  }
  async start(): Promise<{ base_url: string; client_base_path: string; credential_reference: string; credential_value: string; run_token: string; run_header: string; budget_policy: 'MONITOR_ONLY' | 'LIMIT_ENFORCED' }> {
    ensure(this.state !== 'LISTENING', 'EGRESS_STATE', 'Gateway already listening');
    this.server = createServer((req, res) => { void this.handle(req, res).catch(error => { this.writeError(res, 500, 'unexpected', error instanceof Error ? error.message : 'gateway error'); }); });
    // A fetch client (the test harness and some DSH transports) rejects blocked
    // ports before sending. Never expose the gateway on such a port.
    const address = await listenOnSafePort(this.server, '127.0.0.1', this.config.listenPort ?? 0);
    this.baseUrl = `http://127.0.0.1:${address.port}`;
    this.state = 'LISTENING';
    return { base_url: this.baseUrl!, client_base_path: this.config.protocol === 'anthropic-messages' ? '/anthropic' : '/v1', credential_reference: this.config.credentialEnv, credential_value: this.credential, run_token: this.runToken, run_header: 'x-agentflow-egress-run', budget_policy: this.config.budgetPolicy };
  }
  /** Issue a credential bound to one trusted execution scope. A per-Attempt
   * credential invalidates itself when the Attempt generation advances. */
  issueCredential(input: z.input<typeof EgressCredentialScopeSchema>): { token: string; scope: EgressCredentialScope } {
    const scope = EgressCredentialScopeSchema.parse(input);
    ensure(scope.projectId === this.config.projectId, 'EGRESS_CREDENTIAL_SCOPE', 'Credential scope belongs to another project');
    const token = `egress_scope_${randomBytes(24).toString('hex')}`;
    this.credentials.set(token, { digest: createHash('sha256').update(token).digest(), scope, revoked: false });
    return { token, scope };
  }
  revokeCredential(token: string): boolean {
    const entry = this.credentials.get(token);
    if (!entry) return false;
    entry.revoked = true; this.credentials.delete(token);
    return true;
  }
  /** Revoke every credential of an Attempt; called when its Session closes or
   * its execution generation is superseded. */
  revokeAttempt(attemptId: string): number {
    let revoked = 0;
    for (const [token, entry] of [...this.credentials]) if (entry.scope.attemptId === attemptId) { entry.revoked = true; this.credentials.delete(token); revoked++; }
    return revoked;
  }
  private authenticate(req: IncomingMessage): EgressCredentialScope | null {
    // OpenAI-compatible clients send Bearer; Anthropic-compatible clients send
    // x-api-key. Both are compared against the same trusted credential registry.
    const header = req.headers.authorization;
    const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
    const apiKey = req.headers['x-api-key'];
    const token = bearer ?? (typeof apiKey === 'string' && apiKey.length > 0 ? apiKey : null);
    if (!token) return null;
    if (token.length === this.credential.length && timingSafeEqual(Buffer.from(token), Buffer.from(this.credential))) return { projectId: this.config.projectId };
    const digest = createHash('sha256').update(token).digest();
    for (const [key, entry] of this.credentials) {
      if (entry.revoked || key.length !== token.length) continue;
      if (timingSafeEqual(entry.digest, digest)) return entry.scope;
    }
    return null;
  }
  /** Propagate a trusted stop/cancel intent to every live upstream request.
   * Aborting only ends local waiting; the Operation keeps its UNKNOWN/usage
   * semantics and the Reservation is never zeroed by this call. */
  cancelLive(reason: 'HOST_CANCELLED' | 'HOST_SHUTDOWN' | 'HOST_LEASE_LOST' | 'CLIENT_DISCONNECTED' = 'HOST_CANCELLED'): number {
    let cancelled = 0;
    for (const [controller, state] of this.live) {
      if (controller.signal.aborted) continue;
      state.reason = state.reason ?? reason;
      controller.abort();
      cancelled++;
    }
    return cancelled;
  }
  async close(): Promise<void> {
    this.state = 'STOPPED';
    this.cancelLive('HOST_SHUTDOWN');
    const server = this.server; this.server = null; this.baseUrl = null;
    if (server) {
      // Aborted handlers release their responses; force-close anything left so a
      // shutdown cannot hang on a socket that never produced headers.
      server.closeAllConnections?.();
      await new Promise<void>(done => server.close(() => done()));
    }
  }
  private writeError(res: ServerResponse, status: number, code: string, message: string) {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: { type: 'agentflow_egress_error', code, message } }));
  }
  /** Counts and exposes the exact rejection reason without a second audit store. */
  private reject(res: ServerResponse, status: number, code: string, message: string) {
    this.rejections++;
    this.lastRejection = { code, message: message.slice(0, 300), at: new Date().toISOString() };
    this.writeError(res, status, code, message);
  }
  private authorized(req: IncomingMessage, name: string, expected: string): boolean {
    const value = req.headers[name];
    if (typeof value !== 'string' || value.length !== expected.length) return false;
    try { return timingSafeEqual(Buffer.from(value), Buffer.from(expected)); } catch { return false; }
  }
  private async body(req: IncomingMessage): Promise<{ raw: Buffer; json: unknown }> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > this.config.maxBodyBytes) throw Object.assign(new Error('Request body exceeds the gateway bound'), { code: 'EGRESS_BODY_BOUND' });
      chunks.push(Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks);
    try { return { raw, json: JSON.parse(raw.toString('utf8')) as unknown }; }
    catch { throw Object.assign(new Error('Request body is not JSON'), { code: 'EGRESS_BODY_JSON' }); }
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    ensure(req.method === 'POST' && req.url === this.adapter.apiPath, 'EGRESS_ROUTE', 'Only the approved provider API path is proxied');
    const credentialScope = this.authenticate(req);
    if (!credentialScope) { this.reject(res, 401, 'EGRESS_AUTH', 'Gateway credential rejected'); return; }
    if (this.config.requireRunHeader && !this.authorized(req, 'x-agentflow-egress-run', this.runToken)) { this.reject(res, 401, 'EGRESS_RUN', 'Run association header rejected'); return; }
    let payload: { raw: Buffer; json: unknown };
    try { payload = await this.body(req); }
    catch (error) { this.reject(res, 400, 'EGRESS_BODY', error instanceof Error ? error.message : 'invalid body'); return; }
    const info = this.adapter.requestInfo(payload.json);
    if (info.model !== this.config.model) { this.reject(res, 403, 'EGRESS_MODEL', 'Provider model is not the approved model'); return; }
    const maxOutput = info.maxOutputTokens ?? this.config.limits.maxOutputTokensPerRequest;
    if (maxOutput > this.config.limits.maxOutputTokensPerRequest) { this.reject(res, 403, 'EGRESS_OUTPUT_CAP', 'Requested output tokens exceed the approved per-request cap'); return; }
    let binding: ReturnType<ProviderEgressGateway['bind']>;
    try { binding = this.bind(findEgressIdentity(payload.json), credentialScope); }
    catch (error) { this.reject(res, 403, 'EGRESS_IDENTITY', error instanceof Error ? error.message : 'identity rejected'); return; }
    const cap = this.checkCaps(binding);
    if (!cap.allowed) { this.reject(res, 403, cap.code, cap.reason); return; }
    const requestId = randomUUID(), key = `egress/${requestId}`;
    const operationPayload = { request_id: requestId, protocol: this.config.protocol, request_bytes: payload.raw.length, request_sequence: cap.sequence, dispatch_operation_id: binding.dispatchOperationId };
    let operation;
    try {
      operation = this.operations.prepare({
        attemptId: binding.attemptId, operationType: 'MODEL_INVOCATION', provider: this.config.provider, modelId: this.config.model,
        idempotencyKey: key, payload: operationPayload,
        paid: true, pricingSnapshotId: this.config.pricingSnapshotId, maxDispatches: 1,
      }, `${key}/prepare`);
    }
    catch (error) { this.reject(res, 409, 'EGRESS_OPERATION', error instanceof Error ? error.message : 'operation rejected'); return; }
    const reservation = this.deps.budget.reserve(operation.id, { inputTokens: this.inputEstimate(payload.raw), outputTokens: maxOutput, cachedTokens: 0 }, `${key}/reserve`);
    if (!reservation.allowed) {
      this.operations.cancelPrepared(operation.id, `${key}/cancel`);
      this.reject(res, 402, 'EGRESS_BUDGET', reservation.reason); return;
    }
    const session = this.deps.sessionBinding?.(binding.dispatchOperationId) ?? null;
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'provider-egress-gateway');
    const requestRecord = RequestRecord.parse({
      request_id: requestId, project_id: binding.projectId, plan_version_id: binding.planVersionId, task_id: binding.taskId, attempt_id: binding.attemptId,
      dispatch_operation_id: binding.dispatchOperationId, agent_session_id: session?.agentSessionId ?? null, dsh_session_id: session?.externalSessionId ?? null,
      provider: this.config.provider, model: this.config.model, request_sequence: cap.sequence, operation_id: operation.id, reservation_id: reservation.reservation.id,
      pricing_snapshot_id: this.config.pricingSnapshotId, request_bytes: payload.raw.length, max_output_tokens: maxOutput, protocol: this.config.protocol,
    });
    evidence.record({ attemptId: binding.attemptId, operationId: operation.id, evidenceType: 'PROVIDER_EGRESS_REQUEST', content: requestRecord }, `${key}/request-record`);
    this.requests++;
    const observer = this.adapter.createObserver();
    const meta: ForwardMeta = { failure_phase: 'PRE_SEND', abort_reason: null, transport_code: null, rate_limit_kind: 'NONE', retry_after_ms: null, upstream_retries: 0 };
    this.proxy.register(operation.id, () => this.forward(payload.raw, res, observer, meta));
    let result: Awaited<ReturnType<OperationService['dispatch']>>;
    // The lease must outlive the total upstream lifetime; otherwise a healthy but
    // slow response would be marked UNKNOWN by lease expiry while still live.
    const leaseMs = Math.min(3600000, Math.max(this.config.timeoutMs, this.config.totalTimeoutMs + 30000));
    try { result = await this.operations.dispatch(operation.id, operationPayload, `${key}/send`, leaseMs); }
    catch (error) {
      this.proxy.discard(operation.id);
      this.unknowns++;
      this.writeError(res, 502, 'EGRESS_FORWARD', error instanceof Error ? error.message : 'forward failed');
      throw error;
    }
    if (result.status === 'UNKNOWN') {
      this.unknowns++;
      if (!res.headersSent) this.writeError(res, 502, 'EGRESS_UNKNOWN', 'The provider outcome is unknown; no automatic retry is performed');
      else if (!res.writableEnded) res.destroy();
    }
    else if (result.status === 'FAILED' && (result.errorMessage ?? '').startsWith('CONNECT_FAILED')) {
      // Pre-send transport failure: TCP/TLS/DNS failed, so no provider request
      // was delivered. The Operation is FAILED, while any retained cost stays
      // conservative and is never silently zeroed.
      if (!res.headersSent) this.writeError(res, 502, 'EGRESS_CONNECT_FAILED', result.errorMessage ?? 'CONNECT_FAILED');
      else if (!res.writableEnded) res.destroy();
    }
    else if (!res.headersSent) this.writeError(res, 502, 'EGRESS_NO_RESPONSE', 'The gateway finished without a client response');
    else if (!res.writableEnded) res.end();
    const observation = observer.result();
    const reservationState = this.deps.kernel.store.atomic(tx => tx.get('budget_reservations', reservation.reservation.id)).status;
    evidence.record({
      attemptId: binding.attemptId, operationId: operation.id, evidenceType: 'PROVIDER_EGRESS_RESULT',
      content: {
        request_id: requestId, operation_id: operation.id, reservation_id: reservation.reservation.id, http_status: Number(res.statusCode),
        provider_request_id: observation.headerRequestId ?? observation.completionId,
        provider_request_id_source: observation.headerRequestId ? 'RESPONSE_HEADER' : observation.completionId ? 'RESPONSE_BODY_ID' : 'UNAVAILABLE',
        completion_id: observation.completionId, usage_source: observation.usage ? 'PROVIDER_RESPONSE' : 'UNAVAILABLE',
        usage_status: observation.usage ? 'REPORTED' : 'UNKNOWN', usage: observation.usage, raw_usage: observation.rawUsage,
        settlement_status: reservationState, operation_status: result.status, stream_error: observation.streamError,
        failure_phase: meta.failure_phase, abort_reason: meta.abort_reason, transport_code: meta.transport_code,
        client_disconnected: meta.abort_reason === 'CLIENT_DISCONNECTED',
        rate_limit_kind: meta.rate_limit_kind, retry_after_ms: meta.retry_after_ms, upstream_retries: meta.upstream_retries,
        cached_tokens_reported: observation.rawUsage !== null && Object.prototype.hasOwnProperty.call(observation.rawUsage ?? {}, 'prompt_tokens_details') && Object.prototype.hasOwnProperty.call((observation.rawUsage?.prompt_tokens_details as Record<string, unknown> | undefined) ?? {}, 'cached_tokens'),
      },
    }, `${key}/result-record`);
  }
  private bind(identity: EgressIdentity | null, scope: EgressCredentialScope) {
    return this.deps.kernel.store.atomic(tx => {
      const projectId = this.config.projectId;
      const activeDispatch = (attemptId: string) => tx.list('external_operations').filter(op => op.attemptId === attemptId && op.operationType === 'AGENT_DISPATCH' && ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING'].includes(op.status)).at(-1);
      const validate = (attemptId: string, expected: EgressIdentity | null) => {
        const attempt = tx.get('task_attempts', Id.parse(attemptId));
        ensure(attempt.projectId === projectId, 'EGRESS_IDENTITY', 'Attempt belongs to another project');
        ensure(['DISPATCHING', 'RUNNING'].includes(attempt.status), 'EGRESS_IDENTITY', 'Attempt is not executing');
        // A credential issued for one Attempt can never speak for another, and a
        // superseded execution generation can never issue a new provider request.
        if (scope.attemptId) ensure(scope.attemptId === attempt.id, 'EGRESS_CREDENTIAL_ATTEMPT', 'Credential is bound to another Attempt');
        if (scope.executionGeneration !== undefined) ensure(scope.executionGeneration === attempt.executionGeneration, 'EGRESS_CREDENTIAL_GENERATION', 'Credential generation is superseded');
        if (scope.planVersionId) ensure(scope.planVersionId === attempt.planVersionId, 'EGRESS_CREDENTIAL_PLAN', 'Credential is bound to another PlanVersion');
        const task = tx.repositories.tasks.get(attempt.taskId);
        if (scope.taskId) ensure(scope.taskId === task.id, 'EGRESS_CREDENTIAL_TASK', 'Credential is bound to another Task');
        ensure(task.projectId === attempt.projectId && task.planVersionId === attempt.planVersionId, 'EGRESS_IDENTITY', 'Task scope mismatch');
        if (expected) ensure(expected.task_id === task.id && expected.plan_version_id === attempt.planVersionId, 'EGRESS_IDENTITY', 'Envelope identity differs from the Attempt');
        const version = tx.repositories.versions.get(task.planVersionId), plan = tx.repositories.plans.get(version.planId), run = tx.repositories.runs.get(task.runId);
        ensure(plan.projectId === projectId && plan.activeVersionId === version.id && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && this.deps.kernel.runtime.hash(version.snapshot) === version.contentHash, 'EGRESS_PLAN', 'Active approved PlanVersion required');
        ensure(run.state === 'ACTIVE', 'EGRESS_PLAN', 'Active project run required');
        const dispatch = activeDispatch(attemptId);
        ensure(dispatch, 'EGRESS_DISPATCH', 'No active Builder dispatch exists for this Attempt');
        if (scope.dispatchOperationId) ensure(scope.dispatchOperationId === dispatch.id, 'EGRESS_CREDENTIAL_DISPATCH', 'Credential is bound to another Dispatch');
        return { projectId, planVersionId: attempt.planVersionId, taskId: task.id, attemptId: attempt.id, dispatchOperationId: dispatch.id };
      };
      if (identity) {
        ensure(identity.project_id === projectId, 'EGRESS_IDENTITY', 'Envelope project differs from the gateway project');
        // A per-Attempt credential is authoritative: the envelope may not widen it.
        ensure(!scope.attemptId || scope.attemptId === identity.attempt_id, 'EGRESS_CREDENTIAL_ATTEMPT', 'Envelope Attempt differs from the credential scope');
        return validate(identity.attempt_id, identity);
      }
      if (scope.attemptId) return validate(scope.attemptId, null);
      const candidates = tx.list('task_attempts').filter(attempt => attempt.projectId === projectId && ['DISPATCHING', 'RUNNING'].includes(attempt.status) && activeDispatch(attempt.id));
      ensure(candidates.length === 1, 'EGRESS_IDENTITY_AMBIGUOUS', 'A request without the AgentFlow envelope requires exactly one active Builder Attempt');
      return validate(candidates[0]!.id, null);
    });
  }
  private checkCaps(binding: { projectId: string; taskId: string; attemptId: string; dispatchOperationId: string }): { allowed: true; sequence: number } | { allowed: false; code: string; reason: string } {
    // MONITOR_ONLY must not pay for a full historical Evidence scan on every
    // model request. The request is still prepared, reserved and metered.
    if (this.config.budgetPolicy === 'MONITOR_ONLY') return { allowed: true, sequence: this.requests + 1 };
    const records = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'PROVIDER_EGRESS_REQUEST')).flatMap(record => {
      const inspection = this.deps.evidence.inspect(record), parsed = RequestRecord.safeParse(inspection.content);
      return inspection.valid && parsed.success ? [parsed.data] : [];
    });
    const prompt = records.filter(record => record.dispatch_operation_id === binding.dispatchOperationId).length;
    const attempt = records.filter(record => record.attempt_id === binding.attemptId).length;
    const task = records.filter(record => record.task_id === binding.taskId).length;
    const run = records.filter(record => record.project_id === binding.projectId).length;
    // MONITOR_ONLY is handled above; LIMIT_ENFORCED keeps every cap strict.
    if (prompt + 1 > this.config.limits.maxProviderRequestsPerPrompt) return { allowed: false, code: 'EGRESS_PROMPT_CAP', reason: `Prompt request cap ${this.config.limits.maxProviderRequestsPerPrompt} reached` };
    if (attempt + 1 > this.config.limits.maxProviderRequestsPerAttempt) return { allowed: false, code: 'EGRESS_ATTEMPT_CAP', reason: `Attempt request cap ${this.config.limits.maxProviderRequestsPerAttempt} reached` };
    if (task + 1 > this.config.limits.maxProviderRequestsPerTask) return { allowed: false, code: 'EGRESS_TASK_CAP', reason: `Task request cap ${this.config.limits.maxProviderRequestsPerTask} reached` };
    if (run + 1 > this.config.limits.maxProviderRequestsPerRun) return { allowed: false, code: 'EGRESS_RUN_CAP', reason: `Run request cap ${this.config.limits.maxProviderRequestsPerRun} reached` };
    const ledger = this.deps.budget.ledger(), settled = ledger.filter(entry => entry.kind === 'SETTLE' && entry.taskId === binding.taskId);
    const tokens = settled.reduce((sum, entry) => sum + (entry.inputTokens ?? 0) + (entry.outputTokens ?? 0), 0);
    if (this.config.limits.maxTotalTokensPerTask && tokens >= this.config.limits.maxTotalTokensPerTask) return { allowed: false, code: 'EGRESS_TASK_TOKENS', reason: `Observed task tokens ${tokens} reached ${this.config.limits.maxTotalTokensPerTask}` };
    const taskCost = settled.reduce((sum, entry) => sum + (entry.actualCost ?? 0), 0);
    if (this.config.limits.maxEstimatedCostPerTask && taskCost >= this.config.limits.maxEstimatedCostPerTask) return { allowed: false, code: 'EGRESS_TASK_COST', reason: `Settled task cost ${taskCost} reached ${this.config.limits.maxEstimatedCostPerTask}` };
    const runSettled = ledger.filter(entry => entry.kind === 'SETTLE' && entry.projectId === binding.projectId), runCost = runSettled.reduce((sum, entry) => sum + (entry.actualCost ?? 0), 0);
    if (this.config.limits.maxTotalEstimatedCostPerRun && runCost >= this.config.limits.maxTotalEstimatedCostPerRun) return { allowed: false, code: 'EGRESS_RUN_COST', reason: `Settled run cost ${runCost} reached ${this.config.limits.maxTotalEstimatedCostPerRun}` };
    return { allowed: true, sequence: prompt + 1 };
  }
  /** Conservative pre-send input upper bound: one token per UTF-8 byte. */
  private inputEstimate(raw: Buffer): number { return Math.max(1, raw.length); }
  private async forward(raw: Buffer, res: ServerResponse, observer: ReturnType<EgressProtocolAdapter['createObserver']>, meta: ForwardMeta): Promise<OperationResponse> {
    const controller = new AbortController(), state: { reason: string | null } = { reason: null };
    this.live.set(controller, state);
    const abort = (reason: string) => { if (controller.signal.aborted) return; state.reason = state.reason ?? reason; controller.abort(); };
    const abortReason = () => state.reason;
    let clientGone = false;
    const closed = () => { if (res.writableEnded) return; clientGone = true; abort('CLIENT_DISCONNECTED'); };
    res.once('close', closed);
    let firstTimer: NodeJS.Timeout | null = null, idleTimer: NodeJS.Timeout | null = null, totalTimer: NodeJS.Timeout | null = null;
    const arm = (current: NodeJS.Timeout | null, ms: number, reason: string): NodeJS.Timeout => { if (current) clearTimeout(current); return setTimeout(() => abort(reason), ms); };
    totalTimer = arm(null, this.config.totalTimeoutMs, 'TOTAL_TIMEOUT');
    firstTimer = arm(null, this.config.firstResponseTimeoutMs, 'FIRST_RESPONSE_TIMEOUT');
    const clearAll = () => { for (const timer of [firstTimer, idleTimer, totalTimer]) if (timer) clearTimeout(timer); firstTimer = idleTimer = totalTimer = null; };
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream, application/json', 'accept-encoding': 'identity', ...this.adapter.authorizationHeaders(this.secret()) };
    let response: Response;
    try {
      // A 429/503 is a provider rejection: nothing was billed and no body was
      // consumed, so a bounded, backed-off resend is safe. The wait honours
      // Retry-After, doubles per attempt with jitter, and never exceeds the
      // configured budget. A quota refusal is never resent.
      let attempt = 0;
      const startedAt = Date.now();
      while (true) {
        await this.paceUpstream(controller.signal);
        response = await fetch(`${this.config.upstreamOrigin.replace(/\/+$/, '')}${this.adapter.apiPath}`, { method: 'POST', headers, body: new Uint8Array(raw), signal: controller.signal, redirect: 'error' });
        if (response.status !== 429 && response.status !== 503) break;
        const verdict = classifyProviderRefusal({
          status: response.status, retryAfter: response.headers.get('retry-after'),
          body: await response.clone().text().catch(() => ''), nowMs: Date.now(),
        });
        meta.rate_limit_kind = verdict.kind; meta.retry_after_ms = verdict.retryAfterMs;
        const base = Math.min(this.config.retryBaseDelayMs * 2 ** attempt, 30000);
        const delay = Math.round((verdict.retryAfterMs ?? base) * (0.8 + Math.random() * 0.4));
        const elapsed = Date.now() - startedAt;
        if (verdict.kind !== 'TRANSIENT' || attempt >= this.config.retryMaxAttempts || elapsed + delay > this.config.transientRetryBudgetMs) break;
        attempt++;
        meta.upstream_retries = attempt;
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
    catch (error) {
      clearAll(); this.live.delete(controller); res.off('close', closed);
      const reason = abortReason(), code = transportCode(error);
      meta.abort_reason = reason; meta.transport_code = code; meta.failure_phase = reason ? 'POST_SEND_UNCONFIRMED' : 'PRE_SEND';
      // A connection that never opened (DNS/TCP/TLS/connect timeout) proves the
      // provider did not receive a request. A reset/timeout after the request was
      // written (or a local abort) remains unknown and is never auto-resent.
      if (!reason && code && PRE_SEND_CODES.has(code)) {
        return { status: 'FAILED', externalOperationId: null, usage: null, detail: `CONNECT_FAILED: ${code}` };
      }
      return { status: 'UNKNOWN', externalOperationId: null, usage: null, detail: `Upstream transport outcome unknown${code ? ` (${code})` : ''}${reason ? `; local abort ${reason}` : ''}; no resend` };
    }
    observer.onHeaders(response.headers);
    meta.failure_phase = 'AWAITING_BODY';
    if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
    const providerRequestId = response.headers.get('x-request-id');
    const common = { 'cache-control': 'no-store', ...(providerRequestId ? { 'x-request-id': providerRequestId } : {}) };
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      clearAll(); this.live.delete(controller);
      if (!res.headersSent) { res.writeHead(response.status, { ...common, 'content-type': response.headers.get('content-type') ?? 'application/json' }); res.end(text.slice(0, 1024 * 1024)); }
      res.off('close', closed);
      meta.failure_phase = 'HTTP_ERROR';
      const detail = meta.rate_limit_kind === 'QUOTA' ? `RATE_LIMIT_QUOTA: HTTP ${response.status}`
        : meta.rate_limit_kind === 'TRANSIENT' ? `RATE_LIMIT_TRANSIENT: HTTP ${response.status}`
        : `Upstream HTTP ${response.status}`;
      return { status: 'FAILED', externalOperationId: providerRequestId, usage: null, detail };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream') && response.body) {
      res.writeHead(200, { ...common, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
      res.flushHeaders();
      const reader = response.body.getReader(), decoder = new TextDecoder();
      idleTimer = arm(null, this.config.streamIdleTimeoutMs, 'STREAM_IDLE_TIMEOUT');
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          idleTimer = arm(idleTimer, this.config.streamIdleTimeoutMs, 'STREAM_IDLE_TIMEOUT');
          observer.onBodyChunk(decoder.decode(part.value, { stream: true }));
          res.write(part.value);
        }
      }
      catch (error) {
        // A client that disconnects after the provider reported usage still
        // leaves a fully determined bill; anything else stays UNKNOWN.
        const settled = observer.result();
        clearAll(); this.live.delete(controller); res.off('close', closed);
        meta.abort_reason = abortReason(); meta.transport_code = transportCode(error); meta.failure_phase = 'STREAM_INTERRUPTED';
        if ((clientGone || abortReason() === 'CLIENT_DISCONNECTED') && settled.usage) {
          return { status: 'SUCCEEDED', externalOperationId: settled.headerRequestId ?? settled.completionId, usage: settled.usage, detail: 'Client disconnected after the provider reported usage' };
        }
        res.destroy();
        return { status: 'UNKNOWN', externalOperationId: settled.headerRequestId ?? settled.completionId, usage: settled.usage, detail: `Upstream stream ended without confirmation${abortReason() ? ` (${abortReason()})` : ''}; no resend` };
      }
      finally { res.off('close', closed); }
      const observation = observer.result();
      clearAll(); this.live.delete(controller);
      meta.failure_phase = 'STREAM_COMPLETE';
      res.end();
      if (observation.streamError) return { status: 'UNKNOWN', externalOperationId: observation.headerRequestId ?? observation.completionId, usage: observation.usage, detail: observation.streamError };
      return { status: 'SUCCEEDED', externalOperationId: observation.headerRequestId ?? observation.completionId, usage: observation.usage, detail: observation.usage ? 'Stream settled with provider usage' : 'Stream settled without provider usage' };
    }
    idleTimer = arm(null, this.config.streamIdleTimeoutMs, 'BODY_IDLE_TIMEOUT');
    let bytes: Buffer;
    try { bytes = Buffer.from(await response.arrayBuffer()); }
    catch (error) {
      clearAll(); this.live.delete(controller); res.off('close', closed);
      meta.abort_reason = abortReason(); meta.transport_code = transportCode(error); meta.failure_phase = 'BODY_INTERRUPTED';
      return { status: 'UNKNOWN', externalOperationId: providerRequestId, usage: null, detail: `Upstream response body was not confirmed${abortReason() ? ` (${abortReason()})` : ''}; no resend` };
    }
    clearAll(); this.live.delete(controller);
    const text = bytes.toString('utf8');
    if (bytes.length > 4 * 1024 * 1024) { meta.failure_phase = 'RESPONSE_BOUND'; return { status: 'UNKNOWN', externalOperationId: providerRequestId, usage: null, detail: 'Upstream JSON response exceeds the gateway bound' }; }
    try { observer.onJson(JSON.parse(text)); } catch { /* non-JSON success body: usage stays unavailable */ }
    const observation = observer.result();
    if (!res.headersSent) { res.writeHead(200, { ...common, 'content-type': response.headers.get('content-type') ?? 'application/json' }); res.end(bytes); }
    res.off('close', closed);
    meta.failure_phase = 'COMPLETE';
    return { status: 'SUCCEEDED', externalOperationId: observation.headerRequestId ?? observation.completionId, usage: observation.usage, detail: observation.usage ? 'Response settled with provider usage' : 'Response settled without provider usage' };
  }
  /** Spaces upstream requests so a fast tool loop does not trip a provider's
   * burst limiter. The slot is reserved before waiting, so concurrent calls keep
   * their order and never leave closer together than the configured interval. */
  private async paceUpstream(signal: AbortSignal): Promise<void> {
    const interval = this.config.minRequestIntervalMs;
    if (!interval) return;
    const now = Date.now(), slot = Math.max(now, this.nextUpstreamAt);
    this.nextUpstreamAt = slot + interval;
    const wait = slot - now;
    if (wait <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, wait);
      const onAbort = () => { clearTimeout(timer); reject(new Error('Upstream pacing aborted')); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  private secret(): string {
    const value = process.env[this.config.credentialEnv];
    ensure(value, 'EGRESS_UPSTREAM_CREDENTIAL', `Upstream credential ${this.config.credentialEnv} is unavailable in the gateway process`);
    return value;
  }
  get status(): EgressStatus {
    const monitor = this.config.budgetPolicy === 'MONITOR_ONLY';
    const enforced = (mode: 'PRE_SEND_ENFORCED' | 'POST_EXECUTION_BOUNDED') => monitor ? 'MONITOR_ONLY' as const : mode;
    return {
      state: this.state, base_url: this.baseUrl, protocol: this.config.protocol, provider: this.config.provider, model: this.config.model,
      upstream_origin: this.config.upstreamOrigin, credential_reference: this.config.credentialEnv, requests: this.requests, rejections: this.rejections, unknowns: this.unknowns,
      budget_policy: this.config.budgetPolicy, issued_credentials: this.credentials.size, live_requests: this.live.size, run_header_enforced: this.config.requireRunHeader, last_rejection: this.lastRejection,
      enforcement: {
        max_provider_requests_per_prompt: enforced('PRE_SEND_ENFORCED'), max_provider_requests_per_attempt: enforced('PRE_SEND_ENFORCED'),
        max_provider_requests_per_task: enforced('PRE_SEND_ENFORCED'), max_provider_requests_per_run: enforced('PRE_SEND_ENFORCED'),
        max_output_tokens_per_request: 'PRE_SEND_ENFORCED', max_total_tokens_per_task: enforced('POST_EXECUTION_BOUNDED'),
        max_estimated_cost_per_task: enforced('POST_EXECUTION_BOUNDED'), max_total_estimated_cost_per_run: enforced('POST_EXECUTION_BOUNDED'),
        input_token_amount_ceiling: 'NOT_ENFORCEABLE',
      },
      limits: this.config.limits,
    };
  }
  /** Durable recovery of interrupted egress requests; UNKNOWN is retained. */
  recover(): number { return this.operations.recover(); }
}
