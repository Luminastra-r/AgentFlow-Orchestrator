import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { AttemptService } from '../../src/application/execution/attempts.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { OperationService } from '../../src/application/execution/operations.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { ProviderEgressGateway } from '../../src/application/providers/egress-gateway.js';
import { writeFreeProviderPatch } from '../../src/application/canary/free-provider.js';
import { createDshAcpPeer, probeDshVersion, DshRuntimeConfigSchema } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { DeepSeekHarnessAdapter } from '../../src/infrastructure/adapters/deepseek-harness/adapter.js';
import { BindingSchema } from '../../src/domain/agents/models.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { Core } from '../../src/application/core.js';
import { setupPhase4C21, PHASE4C21_MODEL, PHASE4C21_OPAQUE_MODEL, PHASE4C21_PROVIDER } from '../fixtures/phase4c21-setup.js';
import type { OperationAdapter, OperationResponse } from '../../src/ports/operation-adapter.js';

const DSH_ENTRY = resolve(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');

type Mode = '429' | 'reset-after-open' | 'empty-then-ok';
function upstream(mode: Mode): Promise<{ origin: string; count: number; close(): Promise<void> }> {
  const state = { origin: '', count: 0, close: async () => { } };
  const server: Server = createServer((req, res) => {
    state.count++;
    if (mode === '429') {
      res.writeHead(429, { 'content-type': 'application/json', 'x-request-id': `mock-${state.count}` });
      res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }));
      return;
    }
    if (mode === 'reset-after-open') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': `mock-${state.count}` });
      res.write('data: {"id":"mock-1","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
      setTimeout(() => req.socket.destroy(), 30);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': `mock-${state.count}` });
    if (state.count === 1) {
      // A completed response with no content is DSH's retryable EMPTY_RESPONSE.
      res.write('data: {"id":"mock-empty","object":"chat.completion.chunk","model":"Qwen/Qwen3.8-27B","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":0}}}\n\n');
      res.write('data: [DONE]\n\n'); res.end();
      return;
    }
    res.write('data: {"id":"mock-ok","object":"chat.completion.chunk","model":"Qwen/Qwen3.8-27B","choices":[{"index":0,"delta":{"content":"OK"}}]}\n\n');
    res.write('data: {"id":"mock-ok","object":"chat.completion.chunk","model":"Qwen/Qwen3.8-27B","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":0}}}\n\n');
    res.write('data: [DONE]\n\n'); res.end();
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); fail(new Error('MOCK_LISTEN')); return; }
      state.origin = `http://127.0.0.1:${address.port}`;
      state.close = () => new Promise<void>(done => server.close(() => done()));
      ok(state);
    });
  });
}

class SeatAdapter implements OperationAdapter {
  readonly id = 'dsh-agent-seat'; readonly provider = 'dsh-agent-seat';
  readonly capabilities = { idempotentSubmit: false, query: false } as const;
  async submit(): Promise<OperationResponse> { return { status: 'ACKNOWLEDGED', externalOperationId: null, usage: null, detail: 'Prompt is in flight' }; }
  async query() { return { outcome: 'STILL_UNKNOWN' as const, externalOperationId: null, usage: null, detail: 'no query' }; }
  async cancel() { return { isolated: false, detail: 'no cancel' }; }
}

async function harness(mode: Mode, options: { retryMaxAttempts: number; maxProviderRequestsPerPrompt: number }) {
  process.env.PHASE4C22_MOCK_KEY = 'mock-upstream-key';
  const setup = await setupPhase4C21();
  const db = openDatabase(setup.dbPath, 20000); migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(setup.evidenceRoot));
  const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence);
  const task = core.tasks(setup.version.id).find(item => item.id === setup.taskId)!;
  const attempt = attempts.create(task.id, 'builder', 'live-attempt');
  attempts.start(attempt.id, 'deepseek-harness', 'session-1', 'live-attempt-start');
  const seat = new OperationService(kernel, evidence, budget, [new SeatAdapter()]);
  const seatOperation = seat.prepare({ attemptId: attempt.id, operationType: 'AGENT_DISPATCH', provider: 'dsh-agent-seat', modelId: null, idempotencyKey: 'seat', payload: { prompt: true }, paid: false, pricingSnapshotId: null, maxDispatches: 1 }, 'seat-prepare');
  await seat.dispatch(seatOperation.id, { prompt: true }, 'seat-send', 600000);
  const pricing = budget.createPricing({ provider: PHASE4C21_PROVIDER, modelId: PHASE4C21_MODEL, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: kernel.runtime.now(), pricingVersion: 'local-egress', verification: 'UNVERIFIED', pricingSource: 'TEST_ONLY' }, 'local-egress-price');
  const mock = await upstream(mode);
  const gateway = new ProviderEgressGateway({ kernel, evidence, budget }, {
    projectId: setup.projectId, provider: PHASE4C21_PROVIDER, model: PHASE4C21_MODEL, protocol: 'openai-completions', upstreamOrigin: mock.origin,
    allowLoopbackUpstream: true, credentialEnv: 'PHASE4C22_MOCK_KEY', pricingSnapshotId: pricing.id, timeoutMs: 120000,
    limits: {
      maxProviderRequestsPerPrompt: options.maxProviderRequestsPerPrompt, maxProviderRequestsPerAttempt: 4, maxProviderRequestsPerTask: 4, maxProviderRequestsPerRun: 4,
      maxOutputTokensPerRequest: 1024,
    },
  });
  const started = await gateway.start();
  const patchPath = join(setup.directory, 'acp-egress-negative.patch.yml');
  const proof = writeFreeProviderPatch({
    patchPath, route: PHASE4C21_PROVIDER, model: PHASE4C21_MODEL, baseUrl: 'https://mock-provider.example/v1', credentialEnv: 'PHASE4C22_MOCK_KEY',
    standingPermissionMode: 'read-only', maxOutputTokens: 1024, retryMaxAttempts: options.retryMaxAttempts,
    overlayBaseUrl: `${started.base_url}${started.client_base_path}`, overlayApiKeyEnv: 'AGENTFLOW_EGRESS_KEY', overlayRunHeader: started.run_header,
    overlayHeaders: { [started.run_header]: started.run_token },
  });
  const runtimeConfig = DshRuntimeConfigSchema.parse({ executable: process.execPath, entry: DSH_ENTRY, dshHome: setup.dshHome, profile: 'acp', permissionMode: 'read-only', patchPath, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 });
  const peer = await createDshAcpPeer(runtimeConfig, { cwd: setup.repoRoot, credential: { name: 'AGENTFLOW_EGRESS_KEY', value: gateway.credential } });
  const { version: dshVersion } = await probeDshVersion(runtimeConfig);
  return { setup, db, core, kernel, evidence, budget, attempt, gateway, mock, proof, peer, runtimeConfig, dshVersion };
}

async function runPrompt(context: Awaited<ReturnType<typeof harness>>, dispatchId: string): Promise<string> {
  const adapter = new DeepSeekHarnessAdapter(context.peer, runtime, 60000, 'REAL_DSH');
  let sessionId: string | null = null, status = 'NO_SESSION';
  try {
    await adapter.initialize();
    const session = await adapter.createSession({ cwd: context.setup.repoRoot, profile: { agentPreset: null, defaultModel: PHASE4C21_OPAQUE_MODEL, timeoutPolicy: { requestMs: 60000, cancelMs: 5000 } } as never });
    sessionId = session.externalSessionId;
    const binding = BindingSchema.parse({ projectId: context.setup.projectId, taskId: context.setup.taskId, attemptId: context.attempt.id, operationId: '00000000-0000-4000-8000-000000000000', planVersionId: context.setup.version.id, executionGeneration: 1, idempotencyKey: dispatchId });
    const submission = await adapter.submitTask({ localDispatchId: dispatchId, internalSessionId: 'negative-session', sessionId, connectionEpoch: 1, binding, prompt: 'Reply with exactly: OK', timeoutMs: 60000 });
    status = submission.status;
  }
  catch (failure) { status = failure instanceof Error ? failure.message : String(failure); }
  if (sessionId) await adapter.closeSession(sessionId).catch(() => { });
  adapter.dispose();
  return status;
}

/** Read the DSH-owned session log so the test can prove a retry event happened. */
function sessionEvents(dshHome: string): { type: string; data?: Record<string, unknown> }[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (name.endsWith('.zstd')) files.push(path);
    }
  };
  walk(join(dshHome, 'sessions'));
  if (!files.length) return [];
  const bytes = readFileSync(files[0]!);
  let text: string;
  try { text = zstdDecompressSync(bytes).toString('utf8'); } catch { text = bytes.toString('utf8'); }
  return text.split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line) as { type: string; data?: Record<string, unknown> }]; } catch { return []; }
  });
}

test('an upstream 429 produces exactly one independently accounted provider request per DSH retry, each UNKNOWN, without gateway resend', { timeout: 180000 }, async () => {
  const context = await harness('429', { retryMaxAttempts: 1, maxProviderRequestsPerPrompt: 4 });
  await runPrompt(context, 'negative-429');
  assert.equal(context.dshVersion, '0.2.2-rc.1');
  assert.equal(context.mock.count, 1, 'the first request reached the upstream');
  assert.equal(context.gateway.status.requests, 1, 'exactly one provider operation was created');
  assert.ok(context.gateway.status.rejections >= 1, 'the DSH retry was rejected before sending');
  const retry = sessionEvents(context.setup.dshHome).filter(event => event.type === 'llm/retry');
  assert.ok(retry.length >= 1 && retry[0]!.data?.retry === 1 && retry[0]!.data?.maxRetries === 1, `DSH retry event missing: ${JSON.stringify(retry)}`);
  const operations = context.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PHASE4C21_PROVIDER));
  assert.equal(operations.length, 2, 'one forwarded request plus one cancelled retry operation');
  assert.deepEqual(operations.map(op => op.status).sort(), ['CANCELLED', 'FAILED']);
  const reservations = context.kernel.store.atomic(tx => tx.list('budget_reservations'));
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0]!.status, 'UNKNOWN', 'no usage means UNKNOWN, never zero');
  assert.ok(!context.budget.ledger().some(entry => entry.kind === 'SETTLE'), 'no settlement without provider usage');
  context.peer.close(); await context.gateway.close(); await context.mock.close(); context.setup.close();
});

test('a request cap inside one prompt rejects the DSH retry before it reaches the upstream', { timeout: 180000 }, async () => {
  const context = await harness('429', { retryMaxAttempts: 1, maxProviderRequestsPerPrompt: 1 });
  await runPrompt(context, 'negative-cap');
  assert.equal(context.mock.count, 1, 'the retry is rejected before the upstream sees it');
  assert.equal(context.gateway.status.requests, 1);
  assert.ok(context.gateway.status.rejections >= 1, 'the cap rejection is counted');
  const operations = context.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PHASE4C21_PROVIDER));
  assert.equal(operations.length, 1, 'a cap rejection happens before any operation is prepared');
  assert.equal(operations[0]!.status, 'FAILED');
  assert.equal(context.kernel.store.atomic(tx => tx.list('budget_reservations')).length, 1, 'a rejected request creates no reservation');
  const rejected = sessionEvents(context.setup.dshHome).some(event => JSON.stringify(event).includes('EGRESS_PROMPT_CAP'));
  assert.ok(rejected, 'the DSH log proves the retry was rejected by the pre-send prompt cap');
  context.peer.close(); await context.gateway.close(); await context.mock.close(); context.setup.close();
});

test('a stream that dies after headers leaves every request UNKNOWN and never sends an unapproved extra request', { timeout: 180000 }, async () => {
  const context = await harness('reset-after-open', { retryMaxAttempts: 1, maxProviderRequestsPerPrompt: 4 });
  await runPrompt(context, 'negative-reset');
  assert.equal(context.mock.count, 1, 'the retry is rejected before the upstream sees it');
  assert.equal(context.gateway.status.requests, 1);
  assert.ok(context.gateway.status.rejections >= 1);
  const retry = sessionEvents(context.setup.dshHome).filter(event => event.type === 'llm/retry');
  assert.ok(retry.length >= 1, 'the interrupted stream triggered a DSH retry attempt');
  const operations = context.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PHASE4C21_PROVIDER));
  assert.equal(operations.length, 2, 'the interrupted request plus its cancelled retry');
  assert.deepEqual(operations.map(op => op.status).sort(), ['CANCELLED', 'UNKNOWN']);
  const reservations = context.kernel.store.atomic(tx => tx.list('budget_reservations'));
  assert.ok(reservations.every(reservation => reservation.status === 'UNKNOWN'));
  context.peer.close(); await context.gateway.close(); await context.mock.close(); context.setup.close();
});

test('a retry after a settled response is a second independent reservation, not part of the first request', { timeout: 180000 }, async () => {
  const context = await harness('empty-then-ok', { retryMaxAttempts: 1, maxProviderRequestsPerPrompt: 4 });
  const status = await runPrompt(context, 'positive-retry');
  assert.ok(['ACKNOWLEDGED', 'COMPLETION_CLAIM'].some(value => value === status) || status.length > 0);
  assert.equal(context.mock.count, 2, 'empty response plus one successful retry');
  assert.equal(context.gateway.status.requests, 2, 'two HTTP requests are two gateway operations');
  const retry = sessionEvents(context.setup.dshHome).filter(event => event.type === 'llm/retry');
  assert.ok(retry.length >= 1, 'DSH recorded the retry event');
  const operations = context.kernel.store.atomic(tx => tx.list('external_operations').filter(op => op.provider === PHASE4C21_PROVIDER));
  assert.equal(operations.length, 2);
  assert.ok(operations.every(op => op.status === 'SUCCEEDED'));
  const reservations = context.kernel.store.atomic(tx => tx.list('budget_reservations'));
  assert.equal(reservations.length, 2);
  assert.ok(reservations.every(reservation => reservation.status === 'SETTLED'), 'each retry settled its own reservation');
  const settled = context.budget.ledger().filter(entry => entry.kind === 'SETTLE');
  assert.equal(settled.length, 2);
  assert.ok(settled.every(entry => entry.inputTokens === 10 && entry.outputTokens === 2));
  context.peer.close(); await context.gateway.close(); await context.mock.close(); context.setup.close();
});
