import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { FakeClock } from '../fixtures/event-helpers.js';
import { fixture } from '../fixtures/helpers.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { AttemptService } from '../../src/application/execution/attempts.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { OperationService } from '../../src/application/execution/operations.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { ProviderEgressGateway } from '../../src/application/providers/egress-gateway.js';
import { findEgressIdentity, normalizeEgressUsage } from '../../src/application/providers/egress-protocol.js';
import { listenOnSafePort } from '../../src/infrastructure/adapters/safe-listen.js';
import type { OperationAdapter, OperationResponse } from '../../src/ports/operation-adapter.js';

const MODEL = 'Qwen/Qwen3.8-27B', PROVIDER = 'modelscope';

type UpstreamMode = 'stream-usage' | 'json-usage' | 'no-usage' | 'http-429' | 'http-quota' | 'rate-limit-once' | 'reset' | 'anthropic-stream' | 'delay' | 'slow-headers' | 'stall-stream' | 'chunked' | 'hang';
interface Upstream { origin: string; count: number; auth: string[]; closedByClient: number; close(): Promise<void> }
function startUpstream(mode: UpstreamMode): Promise<Upstream> {
  const state: Upstream = { origin: '', count: 0, auth: [], closedByClient: 0, close: async () => { } };
  const server: Server = createServer((req, res) => {
    state.count++; state.auth.push(String(req.headers.authorization ?? req.headers['x-api-key'] ?? ''));
    res.on('close', () => { if (!res.writableEnded) state.closedByClient++; });
    const common = { 'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': `req-${state.count}` };
    if (mode === 'slow-headers') { setTimeout(() => { if (res.destroyed) return; res.writeHead(200, common); res.end('data: {"id":"completion-1","choices":[]}\n\ndata: [DONE]\n\n'); }, 600); return; }
    if (mode === 'stall-stream') {
      res.writeHead(200, common);
      res.write('data: {"id":"completion-1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
      setTimeout(() => { if (res.destroyed) return; res.write('data: [DONE]\n\n'); res.end(); }, 600);
      return;
    }
    if (mode === 'chunked') {
      res.writeHead(200, common);
      let index = 0;
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write('data: {"id":"completion-1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
        if (++index >= 5) {
          clearInterval(timer);
          res.write(`data: {"id":"completion-1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":0}}}\n\n`);
          res.write('data: [DONE]\n\n'); res.end();
        }
      }, 80);
      return;
    }
    if (mode === 'hang') { res.writeHead(200, common); res.write('data: {"id":"completion-1","choices":[]}\n\n'); return; }
    const respond = () => {
      if (mode === 'reset') { req.socket.destroy(); return; }
      if (mode === 'http-429') { res.writeHead(429, { 'content-type': 'application/json', 'x-request-id': `req-${state.count}` }); res.end(JSON.stringify({ error: { message: 'rate limited' } })); return; }
      if (mode === 'http-quota') { res.writeHead(429, { 'content-type': 'application/json', 'x-request-id': `req-${state.count}` }); res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'daily quota exhausted' } })); return; }
      if (mode === 'rate-limit-once' && state.count === 1) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0', 'x-request-id': `req-${state.count}` }); res.end(JSON.stringify({ error: { code: 'limit_burst_rate', message: 'Request rate increased too quickly' } })); return; }
      res.writeHead(200, { 'content-type': mode === 'json-usage' ? 'application/json' : 'text/event-stream; charset=utf-8', 'x-request-id': `req-${state.count}` });
      if (mode === 'json-usage') { res.end(JSON.stringify({ id: 'completion-1', model: MODEL, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } } })); return; }
      if (mode === 'no-usage') { res.end('data: {"id":"completion-1","choices":[]}\n\ndata: [DONE]\n\n'); return; }
      if (mode === 'anthropic-stream') {
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10,"cache_read_input_tokens":2,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n');
        res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end(); return;
      }
      res.write(`data: {"id":"completion-1","object":"chat.completion.chunk","model":"${MODEL}","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n`);
      res.write(`data: {"id":"completion-1","object":"chat.completion.chunk","model":"${MODEL}","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":0}}}\n\n`);
      res.write('data: [DONE]\n\n'); res.end();
    };
    if (mode === 'delay') setTimeout(respond, 250); else respond();
  });
  return listenOnSafePort(server, '127.0.0.1').then(address => {
    state.origin = `http://127.0.0.1:${address.port}`;
    state.close = () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); });
    return state;
  });
}

class SeatAdapter implements OperationAdapter {
  readonly id = 'dsh-agent-seat'; readonly provider = 'dsh-agent-seat';
  readonly capabilities = { idempotentSubmit: false, query: false } as const;
  async submit(): Promise<OperationResponse> { return { status: 'ACKNOWLEDGED', externalOperationId: null, usage: null, detail: 'Prompt is in flight' }; }
  async query() { return { outcome: 'STILL_UNKNOWN' as const, externalOperationId: null, usage: null, detail: 'no query' }; }
  async cancel() { return { isolated: false, detail: 'no cancel' }; }
}

interface EgressFixture {
  readonly gateway: ProviderEgressGateway;
  readonly base: Awaited<ReturnType<ProviderEgressGateway['start']>>;
  readonly upstream: Upstream;
  readonly kernel: ExecutionKernel;
  readonly budget: BudgetService;
  readonly evidence: EvidenceService;
  readonly envelope: Record<string, unknown>;
  readonly credential: string;
  readonly runToken: string;
  readonly projectId: string;
  readonly planVersionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  call(body: Record<string, unknown>, options?: { credential?: string; runToken?: string; path?: string }): Promise<Response>;
}

async function egressFixture(t: import('node:test').TestContext, options: { mode?: UpstreamMode; protocol?: 'openai-completions' | 'anthropic-messages'; budgetLimit?: number; budgetPolicy?: 'MONITOR_ONLY' | 'LIMIT_ENFORCED'; limits?: Partial<{ maxProviderRequestsPerPrompt: number; maxProviderRequestsPerAttempt: number; maxProviderRequestsPerTask: number; maxProviderRequestsPerRun: number; maxOutputTokensPerRequest: number }>; price?: number; firstResponseTimeoutMs?: number; streamIdleTimeoutMs?: number; totalTimeoutMs?: number; originOverride?: string; retryMaxAttempts?: number; retryBaseDelayMs?: number; transientRetryBudgetMs?: number } = {}): Promise<EgressFixture> {
  const f = fixture(t), clock = new FakeClock(), store = new SqliteExecutionStore(f.db), kernel = new ExecutionKernel(store, clock), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(`${f.path}.evidence`));
  const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence);
  const project = f.core.createProject({ name: 'Egress', repositoryPath: join(f.directory, 'input') }, 'egress-project'), plan = f.core.createPlan(project.id, 'Egress plan', 'egress-plan');
  const contract = {
    expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION'] as string[], requiredOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION'],
    minimumSuccessfulOperations: { AGENT_DISPATCH: 0, MODEL_INVOCATION: 0 }, maximumOperationCount: 20,
    requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'MODEL_INVOCATION_RECORD', 'MODEL_USAGE_RECORD'], expectedOutputCount: 1,
    completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true }, inputManifest: [{ id: 'f0', contentHash: 'a'.repeat(64) }],
  };
  const version = f.core.createVersion(plan.id, null, { requirements: ['R1'], tasks: [{ key: 'files', title: 'Fix a file', requirementIds: ['R1'], expectedOutputs: ['src/math.ts'], requiredChecks: ['test'], reviewerRequired: false, executionContract: contract }], dependencies: [], milestones: [] }, 'egress-v1');
  f.core.approveVersion(version.id, 1, version.contentHash, 'owner', 'egress-approve');
  f.core.activateVersion(version.id, null, 'egress-activate');
  f.core.refreshReadiness(version.id, 'egress-ready');
  const task = f.core.tasks(version.id)[0]!;
  const attempt = attempts.create(task.id, 'builder', 'egress-attempt');
  attempts.start(attempt.id, 'deepseek-harness', 'session-1', 'egress-start');
  const seat = new OperationService(kernel, evidence, budget, [new SeatAdapter()]);
  const seatOperation = seat.prepare({ attemptId: attempt.id, operationType: 'AGENT_DISPATCH', provider: 'dsh-agent-seat', modelId: null, idempotencyKey: 'seat', payload: { prompt: true }, paid: false, pricingSnapshotId: null, maxDispatches: 1 }, 'seat-prepare');
  await seat.dispatch(seatOperation.id, { prompt: true }, 'seat-send', 600000);
  const price = budget.createPricing({ provider: PROVIDER, modelId: MODEL, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: options.price ?? 1, outputPrice: options.price ?? 2, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: clock.now(), pricingVersion: 'egress-price', verification: 'UNVERIFIED', pricingSource: 'TEST_ONLY_FREE_TIER' }, 'egress-price');
  budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: options.budgetLimit ?? 100000, reservationLimit: options.budgetLimit ?? 100000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, 'egress-budget');
  const upstream = options.originOverride
    ? { origin: options.originOverride, count: 0, auth: [], closedByClient: 0, close: async () => { } } satisfies Upstream
    : await startUpstream(options.mode ?? 'stream-usage');
  process.env.TEST_EGRESS_UPSTREAM_KEY = 'real-upstream-secret';
  const gateway = new ProviderEgressGateway({ kernel, evidence, budget }, {
    projectId: project.id, provider: PROVIDER, model: MODEL, protocol: options.protocol ?? 'openai-completions', upstreamOrigin: upstream.origin, allowLoopbackUpstream: true,
    credentialEnv: 'TEST_EGRESS_UPSTREAM_KEY', pricingSnapshotId: price.id, limits: { maxProviderRequestsPerPrompt: 3, maxProviderRequestsPerAttempt: 4, maxProviderRequestsPerTask: 6, maxProviderRequestsPerRun: 8, maxOutputTokensPerRequest: 256, ...options.limits },
    budgetPolicy: options.budgetPolicy ?? 'LIMIT_ENFORCED',
    firstResponseTimeoutMs: options.firstResponseTimeoutMs ?? 600000,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? 180000,
    totalTimeoutMs: options.totalTimeoutMs ?? 900000,
    ...(options.retryMaxAttempts !== undefined ? { retryMaxAttempts: options.retryMaxAttempts } : {}),
    ...(options.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: options.retryBaseDelayMs } : {}),
    ...(options.transientRetryBudgetMs !== undefined ? { transientRetryBudgetMs: options.transientRetryBudgetMs } : {}),
  });
  const base = await gateway.start();
  t.after(async () => { await gateway.close(); await upstream.close(); delete process.env.TEST_EGRESS_UPSTREAM_KEY; });
  const envelope = { protocol: 'agentflow-real-context-v1', identity: { project_id: project.id, plan_version_id: version.id, task_id: task.id, attempt_id: attempt.id } };
  const path = options.protocol === 'anthropic-messages' ? '/anthropic/v1/messages' : '/v1/chat/completions';
  return {
    gateway, base, upstream, kernel, budget, evidence, envelope, credential: base.credential_value, runToken: base.run_token,
    projectId: project.id, planVersionId: version.id, taskId: task.id, attemptId: attempt.id,
    call: (body, callOptions = {}) => fetch(`${base.base_url}${callOptions.path ?? path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(callOptions.credential === undefined ? { authorization: `Bearer ${base.credential_value}` } : { authorization: `Bearer ${callOptions.credential}` }), 'x-agentflow-egress-run': callOptions.runToken ?? base.run_token }, body: JSON.stringify(body) }),
  };
}
function requestBody(f: EgressFixture, options: { model?: string; maxTokens?: number; projectId?: string } = {}) {
  const identity = { ...(f.envelope.identity as Record<string, string>), ...(options.projectId ? { project_id: options.projectId } : {}) };
  return { model: options.model ?? MODEL, stream: true, max_tokens: options.maxTokens ?? 64, messages: [{ role: 'user', content: JSON.stringify({ ...f.envelope, identity }) }, { role: 'user', content: 'Fix the file' }] };
}
async function drain(response: Response): Promise<number> { await response.text(); return response.status; }

test('a real SSE request is bound, reserved, forwarded once, settled and attributed', async t => {
  const f = await egressFixture(t);
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /data:/);
  assert.equal(f.upstream.count, 1);
  assert.equal(f.upstream.auth[0], 'Bearer real-upstream-secret', 'the real provider key is used upstream');
  assert.ok(!f.upstream.auth[0]!.includes(f.credential), 'the gateway credential never reaches upstream');
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER));
  assert.equal(operations.length, 1);
  assert.equal(operations[0]!.status, 'SUCCEEDED');
  assert.match(operations[0]!.idempotencyKey, /^egress\//);
  const reservations = f.kernel.store.atomic(tx => tx.list('budget_reservations'));
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0]!.status, 'SETTLED');
  assert.equal(reservations[0]!.actualCost, 20);
  const settlement = f.budget.ledger().filter(entry => entry.kind === 'SETTLE');
  assert.equal(settlement.length, 1);
  assert.equal(settlement[0]!.inputTokens, 10);
  assert.equal(settlement[0]!.outputTokens, 5);
  const records = f.kernel.store.atomic(tx => tx.list('evidence_records'));
  assert.ok(records.some(record => record.evidenceType === 'PROVIDER_EGRESS_REQUEST'));
  const resultEvidence = records.find(record => record.evidenceType === 'PROVIDER_EGRESS_RESULT')!;
  const body = f.evidence.inspect(resultEvidence).content as Record<string, unknown>;
  assert.equal(body.provider_request_id, 'req-1');
  assert.equal(body.provider_request_id_source, 'RESPONSE_HEADER');
  assert.equal(body.usage_source, 'PROVIDER_RESPONSE');
  assert.equal(body.settlement_status, 'SETTLED');
  assert.equal(f.gateway.status.requests, 1);
});

test('authentication, run association, model and project binding reject before any upstream call', async t => {
  const f = await egressFixture(t);
  assert.equal((await f.call(requestBody(f), { credential: 'wrong' })).status, 401);
  assert.equal((await f.call(requestBody(f), { runToken: 'wrong' })).status, 401);
  assert.equal(await drain(await f.call(requestBody(f, { model: 'other/model' }))), 403);
  assert.equal(await drain(await f.call(requestBody(f, { projectId: '00000000-0000-4000-8000-000000000000' }))), 403);
  assert.equal(f.upstream.count, 0);
  assert.equal(f.gateway.status.rejections, 4);
});

test('the request cap is enforced before sending and counts every provider request', async t => {
  const f = await egressFixture(t, { limits: { maxProviderRequestsPerPrompt: 1, maxProviderRequestsPerAttempt: 3, maxProviderRequestsPerTask: 3, maxProviderRequestsPerRun: 3 } });
  assert.equal(await drain(await f.call(requestBody(f))), 200);
  const second = await f.call(requestBody(f));
  assert.equal(second.status, 403);
  assert.match(await second.text(), /EGRESS_PROMPT_CAP/);
  assert.equal(f.upstream.count, 1, 'no upstream call after the cap is reached');
});

test('an insufficient budget rejects before forwarding and leaves no charge', async t => {
  const f = await egressFixture(t, { budgetLimit: 1, price: 1000 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 402);
  assert.match(await response.text(), /EGRESS_BUDGET/);
  assert.equal(f.upstream.count, 0);
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations')).length, 0);
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER)).length, 1);
});

test('an upstream 429 is returned as failed and its cost stays UNKNOWN without resend', async t => {
  const f = await egressFixture(t, { mode: 'http-429' });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 429);
  assert.equal(f.upstream.count, 1);
  const operation = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
  assert.equal(operation.status, 'FAILED');
  const reservation = f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!;
  assert.equal(reservation.status, 'UNKNOWN');
  assert.ok(!f.budget.ledger().some(entry => entry.kind === 'SETTLE'), 'no settlement for an unknown cost');
});

test('a bounded retry resends a refused 429 exactly once', async t => {
  const f = await egressFixture(t, { mode: 'http-429', retryMaxAttempts: 1 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 429);
  assert.equal(f.upstream.count, 2, 'one original request plus one bounded resend');
  const operation = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
  assert.equal(operation.status, 'FAILED', 'a refusal with no accepted work is still failed, never SUCCEEDED');
});

test('a temporary 429 honours Retry-After and then succeeds', async t => {
  const f = await egressFixture(t, { mode: 'rate-limit-once', retryMaxAttempts: 3, retryBaseDelayMs: 10, transientRetryBudgetMs: 5000 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 200, 'the retried request reaches the provider');
  assert.equal(f.upstream.count, 2, 'one refusal plus one accepted request');
  const operation = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
  assert.equal(operation.status, 'SUCCEEDED');
});

test('a quota refusal is never resent and is reported as a quota limit', async t => {
  const f = await egressFixture(t, { mode: 'http-quota', retryMaxAttempts: 3, retryBaseDelayMs: 10, transientRetryBudgetMs: 5000 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 429);
  assert.equal(f.upstream.count, 1, 'quota exhaustion is not a burst and must not hammer the provider');
  const operation = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
  assert.equal(operation.status, 'FAILED');
  assert.match(operation.errorMessage ?? '', /RATE_LIMIT_QUOTA/);
});

test('a dropped upstream connection yields UNKNOWN and never a blind retry', async t => {
  const f = await egressFixture(t, { mode: 'reset' });
  const response = await f.call(requestBody(f)).catch(() => null);
  assert.ok(response === null || response.status >= 400);
  assert.equal(f.upstream.count, 1);
  const operation = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
  assert.equal(operation.status, 'UNKNOWN');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'UNKNOWN');
  assert.equal(f.upstream.count, 1, 'no automatic resend');
});

test('a successful response without provider usage keeps the reservation UNKNOWN', async t => {
  const f = await egressFixture(t, { mode: 'no-usage' });
  assert.equal(await drain(await f.call(requestBody(f))), 200);
  const operation = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
  assert.equal(operation.status, 'SUCCEEDED');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'UNKNOWN');
  const record = f.kernel.store.atomic(tx => tx.list('evidence_records')).find(e => e.evidenceType === 'PROVIDER_EGRESS_RESULT')!;
  const body = f.evidence.inspect(record).content as Record<string, unknown>;
  assert.equal(body.usage_source, 'UNAVAILABLE');
  assert.equal(body.usage_status, 'UNKNOWN');
});

test('the same request can be recorded twice as two independently reserved provider requests', async t => {
  const f = await egressFixture(t);
  const first = await f.call(requestBody(f)), firstText = await first.text();
  const diagnostic = () => JSON.stringify({ gateway: f.gateway.status, operations: f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER).map(op => ({ status: op.status, error: op.errorMessage }))) });
  assert.equal(first.status, 200, `${firstText} ${diagnostic()}`);
  const second = await f.call(requestBody(f)), secondText = await second.text();
  assert.equal(second.status, 200, `${secondText} ${diagnostic()}`);
  assert.equal(f.upstream.count, 2);
  const operations = f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER));
  assert.equal(operations.length, 2);
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations')).length, 2);
  const records = f.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.evidenceType === 'PROVIDER_EGRESS_REQUEST'));
  assert.equal(records.length, 2);
  assert.deepEqual(records.map(record => (f.evidence.inspect(record).content as { request_sequence: number }).request_sequence).sort(), [1, 2]);
});

test('the Anthropic Messages adapter forwards SSE and settles usage from message_start/message_delta', async t => {
  const f = await egressFixture(t, { mode: 'anthropic-stream', protocol: 'anthropic-messages' });
  const body = { model: MODEL, stream: true, max_tokens: 64, messages: [{ role: 'user', content: JSON.stringify(f.envelope) }] };
  const response = await f.call(body);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /message_stop/);
  assert.equal(f.upstream.count, 1);
  const reservation = f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!;
  assert.equal(reservation.status, 'SETTLED');
  const settlement = f.budget.ledger().find(entry => entry.kind === 'SETTLE')!;
  assert.equal(settlement.inputTokens, 12);
  assert.equal(settlement.cachedTokens, 2);
  assert.equal(settlement.outputTokens, 5);
  assert.equal(settlement.actualCost, 20);
});

test('usage normalization refuses inconsistent provider numbers instead of shrinking the bill', () => {
  assert.deepEqual(normalizeEgressUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } }), { inputTokens: 10, outputTokens: 5, cachedTokens: 0 });
  assert.equal(normalizeEgressUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 14, prompt_tokens_details: { cached_tokens: 0 } }), null);
  assert.equal(normalizeEgressUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 }, input_tokens: 3 }), null);
  assert.equal(findEgressIdentity({ messages: [{ role: 'user', content: JSON.stringify({ protocol: 'agentflow-real-context-v1', identity: { project_id: 'p', plan_version_id: 'v', task_id: 't', attempt_id: 'a' } }) }] })?.attempt_id, 'a');
  assert.equal(findEgressIdentity({ messages: [{ role: 'user', content: 'plain' }] }), null);
});

test('a per-Attempt credential cannot speak for another Attempt, envelope or PlanVersion', async t => {
  const f = await egressFixture(t);
  const bound = f.gateway.issueCredential({ projectId: f.projectId, planVersionId: f.planVersionId, taskId: f.taskId, attemptId: f.attemptId, executionGeneration: 1 });
  const accepted = await f.call(requestBody(f), { credential: bound.token });
  assert.equal(accepted.status, 200); await accepted.text();
  const foreignAttempt = await f.call(requestBody(f), { credential: f.gateway.issueCredential({ projectId: f.projectId, attemptId: '00000000-0000-4000-8000-000000000001' }).token });
  assert.equal(await drain(foreignAttempt), 403);
  const foreignPlan = await f.call(requestBody(f), { credential: f.gateway.issueCredential({ projectId: f.projectId, planVersionId: '00000000-0000-4000-8000-000000000002', attemptId: f.attemptId }).token });
  assert.equal(await drain(foreignPlan), 403);
  const superseded = await f.call(requestBody(f), { credential: f.gateway.issueCredential({ projectId: f.projectId, attemptId: f.attemptId, executionGeneration: 2 }).token });
  assert.equal(await drain(superseded), 403);
  // A run-scoped credential is still bound by the Host-written envelope.
  const wrongEnvelope = requestBody(f);
  (wrongEnvelope.messages as { content: string }[])[0]!.content = JSON.stringify({ ...f.envelope, identity: { ...(f.envelope.identity as Record<string, string>), attempt_id: '00000000-0000-4000-8000-000000000003' } });
  assert.equal(await drain(await f.call(wrongEnvelope)), 403);
  assert.equal(f.upstream.count, 1, 'only the correctly bound request reached the upstream');
});

test('revoking a credential or an Attempt stops new provider requests immediately', async t => {
  const f = await egressFixture(t);
  const first = f.gateway.issueCredential({ projectId: f.projectId, attemptId: f.attemptId, executionGeneration: 1 });
  assert.equal(await drain(await f.call(requestBody(f), { credential: first.token })), 200);
  assert.equal(f.gateway.revokeCredential(first.token), true);
  assert.equal(await drain(await f.call(requestBody(f), { credential: first.token })), 401);
  const second = f.gateway.issueCredential({ projectId: f.projectId, attemptId: f.attemptId, executionGeneration: 1 });
  assert.equal(f.gateway.revokeAttempt(f.attemptId), 1);
  assert.equal(await drain(await f.call(requestBody(f), { credential: second.token })), 401);
  assert.equal(f.upstream.count, 1, 'a closed session credential cannot be reused');
});

test('MONITOR_ONLY keeps counting but never stops an approved run on request thresholds', async t => {
  const f = await egressFixture(t, { budgetPolicy: 'MONITOR_ONLY', limits: { maxProviderRequestsPerPrompt: 1, maxProviderRequestsPerAttempt: 1, maxProviderRequestsPerTask: 1, maxProviderRequestsPerRun: 1 } });
  assert.equal(await drain(await f.call(requestBody(f))), 200);
  assert.equal(await drain(await f.call(requestBody(f))), 200);
  assert.equal(await drain(await f.call(requestBody(f))), 200);
  assert.equal(f.upstream.count, 3, 'every request still reached the provider');
  assert.equal(f.gateway.status.requests, 3);
  assert.equal(f.gateway.status.budget_policy, 'MONITOR_ONLY');
  assert.equal(f.gateway.status.enforcement.max_provider_requests_per_prompt, 'MONITOR_ONLY');
  assert.equal(f.gateway.status.enforcement.max_output_tokens_per_request, 'PRE_SEND_ENFORCED', 'model output bounds stay enforced');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations')).length, 3, 'every request is still reserved and settled');
  assert.equal(f.budget.ledger().filter(entry => entry.kind === 'SETTLE').length, 3);
});

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const modelOperation = (f: EgressFixture) => f.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PROVIDER))[0]!;
const resultEvidence = (f: EgressFixture) => {
  const record = f.kernel.store.atomic(tx => tx.list('evidence_records')).find(e => e.evidenceType === 'PROVIDER_EGRESS_RESULT')!;
  return f.evidence.inspect(record).content as Record<string, unknown>;
};

test('4F-A1: no first response is UNKNOWN, retains cost, aborts the live request and never resends', async t => {
  const f = await egressFixture(t, { mode: 'slow-headers', firstResponseTimeoutMs: 200, totalTimeoutMs: 3000 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /EGRESS_UNKNOWN/);
  assert.equal(f.upstream.count, 1);
  await delay(500);
  assert.equal(f.upstream.count, 1, 'a Prompt timeout never becomes a blind resend');
  assert.equal(modelOperation(f).status, 'UNKNOWN');
  assert.equal(modelOperation(f).dispatchCount, 1);
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'UNKNOWN');
  assert.ok(!f.budget.ledger().some(entry => entry.kind === 'SETTLE'), 'no settlement without provider usage');
  const evidence = resultEvidence(f);
  assert.equal(evidence.abort_reason, 'FIRST_RESPONSE_TIMEOUT');
  assert.equal(evidence.failure_phase, 'POST_SEND_UNCONFIRMED');
  assert.equal(f.gateway.status.live_requests, 0);
  assert.equal(f.upstream.closedByClient, 1, 'the aborted upstream socket was released');
});

test('4F-A2: a stalled stream is UNKNOWN and its upstream connection is closed', async t => {
  const f = await egressFixture(t, { mode: 'stall-stream', streamIdleTimeoutMs: 200, totalTimeoutMs: 4000 });
  const response = await f.call(requestBody(f));
  // SSE headers were already forwarded, so the HTTP status stays 200 while the
  // body is cut; the constrained state is the Operation, not the status code.
  assert.equal(response.status, 200);
  await response.text().catch(() => '');
  assert.equal(f.upstream.count, 1);
  assert.equal(modelOperation(f).status, 'UNKNOWN');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'UNKNOWN');
  const evidence = resultEvidence(f);
  assert.equal(evidence.abort_reason, 'STREAM_IDLE_TIMEOUT');
  assert.equal(evidence.failure_phase, 'STREAM_INTERRUPTED');
  assert.equal(f.gateway.status.live_requests, 0);
  assert.equal(f.upstream.closedByClient, 1);
});

test('4F-A3: a legitimate long streaming response is not cut by the idle bound', async t => {
  const f = await egressFixture(t, { mode: 'chunked', streamIdleTimeoutMs: 400, totalTimeoutMs: 8000 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /\[DONE\]/);
  assert.equal(modelOperation(f).status, 'SUCCEEDED');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'SETTLED');
  assert.equal(f.budget.ledger().filter(entry => entry.kind === 'SETTLE').length, 1);
  assert.equal(f.upstream.closedByClient, 0);
});

test('4F-A4: a client disconnect aborts the upstream stream and keeps an unreported outcome UNKNOWN', async t => {
  const f = await egressFixture(t, { mode: 'hang', streamIdleTimeoutMs: 5000, totalTimeoutMs: 8000 });
  const controller = new AbortController();
  const pending = fetch(`${f.base.base_url}/v1/chat/completions`, {
    method: 'POST', signal: controller.signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${f.credential}`, 'x-agentflow-egress-run': f.runToken },
    body: JSON.stringify(requestBody(f)),
  }).then(response => response.text()).catch(() => null);
  for (let index = 0; index < 100 && f.upstream.count === 0; index++) await delay(20);
  assert.equal(f.upstream.count, 1);
  controller.abort();
  await pending;
  for (let index = 0; index < 100 && f.upstream.closedByClient === 0; index++) await delay(20);
  assert.equal(f.upstream.closedByClient, 1, 'the gateway closed the upstream socket after the client went away');
  assert.equal(modelOperation(f).status, 'UNKNOWN');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'UNKNOWN');
  assert.equal(resultEvidence(f).abort_reason, 'CLIENT_DISCONNECTED');
  assert.equal(f.gateway.status.live_requests, 0);
});

test('4F-A5: a Host cancel propagates to live upstream requests without zeroing the reservation', async t => {
  const f = await egressFixture(t, { mode: 'hang', streamIdleTimeoutMs: 5000, totalTimeoutMs: 8000 });
  const pending = f.call(requestBody(f)).then(response => response.text()).catch(() => null);
  for (let index = 0; index < 100 && f.gateway.status.live_requests === 0; index++) await delay(20);
  assert.equal(f.gateway.cancelLive('HOST_CANCELLED'), 1);
  await pending;
  assert.equal(modelOperation(f).status, 'UNKNOWN');
  const reservation = f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!;
  assert.equal(reservation.status, 'UNKNOWN');
  assert.equal(resultEvidence(f).abort_reason, 'HOST_CANCELLED');
  assert.equal(f.gateway.status.live_requests, 0);
});

test('4F-A6: a pre-send connection failure is FAILED, not conflated with a sent-unknown request', async t => {
  const probe = createServer((_req, res) => res.end());
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()));
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const deadOrigin = `http://127.0.0.1:${address.port}`;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const f = await egressFixture(t, { originOverride: deadOrigin, totalTimeoutMs: 3000 });
  const response = await f.call(requestBody(f));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /EGRESS_CONNECT_FAILED/);
  assert.equal(modelOperation(f).status, 'FAILED');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations'))[0]!.status, 'UNKNOWN', 'pre-send cost stays conservative until reconciled');
  const evidence = resultEvidence(f);
  assert.equal(evidence.failure_phase, 'PRE_SEND');
  assert.equal(evidence.operation_status, 'FAILED');
});

test('5B-E1/E5: MONITOR_ONLY ignores every cap, still reserves, and attributes the Builder role', async t => {
  const f = await egressFixture(t, { budgetPolicy: 'MONITOR_ONLY', limits: { maxProviderRequestsPerPrompt: 1, maxProviderRequestsPerAttempt: 1, maxProviderRequestsPerTask: 1, maxProviderRequestsPerRun: 1 } });
  const first = await f.call(requestBody(f));
  assert.equal(first.status, 200, await first.text());
  const second = await f.call(requestBody(f));
  assert.equal(second.status, 200, await second.text());
  assert.equal(f.upstream.count, 2, 'MONITOR_ONLY does not stop an authorized development run');
  assert.equal(f.kernel.store.atomic(tx => tx.list('budget_reservations')).length, 2);
  const settlement = f.kernel.store.atomic(tx => tx.list('budget_ledger_entries')).find(entry => entry.kind === 'SETTLE');
  assert.equal(settlement?.roleId, 'builder', 'the trusted Attempt role attributes the Builder egress cost');
});
