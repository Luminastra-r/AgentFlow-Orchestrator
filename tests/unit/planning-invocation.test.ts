import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { Core } from '../../src/application/core.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { PlanningInvocationService } from '../../src/application/autonomy/planning-invocation.js';
import { ModelProviderError, type ModelEvent, type ModelResponse, type ModelUsage } from '../../src/domain/model-gateway.js';
import type { ModelProvider } from '../../src/ports/model-provider.js';

const reported: ModelUsage = {
  input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 0, reasoning_tokens: null,
  other_token_categories: {}, raw_usage: null, usage_source: 'PROVIDER_RESPONSE', usage_status: 'REPORTED',
};
const unknown: ModelUsage = { ...reported, input_tokens: null, output_tokens: null, total_tokens: null, usage_status: 'UNKNOWN' };

function providerWith(usage: ModelUsage): ModelProvider {
  const response: ModelResponse = {
    request_id: '00000000-0000-4000-8000-000000000001', provider_request_id: 'planner-1', provider_id: 'local-planner', model_id: 'planner-model',
    response_content: '{"goal":"one deliverable"}', finish_reason: 'stop', usage, response_timestamp: runtime.now(), raw_response_evidence: null,
  };
  return {
    id: 'local-planner', protocol: 'chat-completions',
    getCapabilities: () => ({ streaming: true, streaming_usage: true, json_object: false, reasoning: false }),
    invoke: async () => response,
    async *stream(): AsyncIterable<ModelEvent> {
      yield { type: 'text', text: '{"goal":"one deliverable"}' };
      yield { type: 'usage', usage };
      yield { type: 'complete', response };
    },
    normalizeUsage: () => usage,
    normalizeError: () => new ModelProviderError('PROVIDER_ERROR', false),
  };
}

function fixture(usage: ModelUsage) {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-planning-')), evidenceRoot = join(directory, 'evidence');
  mkdirSync(evidenceRoot);
  const db = openDatabase(join(directory, 'core.db'), 5000);
  migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime), kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
  const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot)), budget = new BudgetService(kernel, evidence);
  const project = core.createProject({ name: 'planning-only', repositoryPath: join(directory, 'repo') }, 'planning-project');
  const price = budget.createPricing({
    provider: 'local-planner', modelId: 'planner-model', currency: 'USD', unitsPerCurrency: 1000000,
    inputPrice: 2, outputPrice: 5, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(),
    pricingVersion: 'planning-price-v1', verification: 'UNVERIFIED', pricingSource: 'USER_CONFIG_UNVERIFIED',
  }, 'planning-price');
  const unlimited = { currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10000000, reservationLimit: 10000000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' as const };
  const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, ...unlimited }, 'planning-project-budget');
  budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: 'planner', parentId: projectAccount.id, ...unlimited }, 'planning-planner-budget');
  const service = new PlanningInvocationService({
    kernel, evidence, budget, provider: providerWith(usage), providerId: 'local-planner', modelId: 'planner-model', requestedModel: 'planner-model',
    projectId: project.id, pricingSnapshotId: price.id, executionRoleId: 'planner', maxOutputTokens: 2048, estimatedInputTokens: 20000, timeoutMs: 30000,
  });
  return { db, kernel, budget, project, service, close: () => db.close() };
}

test('a real Planner call is attributed to the Project through the shared Operation, Reservation and Ledger', async () => {
  const f = fixture(reported);
  try {
    const result = await f.service.generate('produce the plan', 'auto/plan-proposal/test');
    assert.equal(result.text, '{"goal":"one deliverable"}');
    assert.equal(result.provider, 'local-planner');
    assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, cachedTokens: 0 });
    const operations = f.kernel.store.atomic(tx => tx.list('external_operations'));
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.projectId, f.project.id);
    assert.equal(operations[0]!.attemptId, undefined);
    assert.equal(operations[0]!.status, 'SUCCEEDED');
    assert.equal(operations[0]!.operationType, 'MODEL_INVOCATION');
    const reservation = f.kernel.store.atomic(tx => tx.get('budget_reservations', operations[0]!.reservationId!));
    assert.equal(reservation.status, 'SETTLED');
    assert.equal(reservation.actualCost, 300);
    const ledger = f.budget.ledger();
    assert.deepEqual(ledger.map(entry => entry.kind).sort(), ['RESERVE', 'SETTLE']);
    assert.ok(ledger.every(entry => entry.projectId === f.project.id && entry.taskId === undefined && entry.attemptId === undefined && entry.roleId === 'planner'));
    assert.equal(ledger.find(entry => entry.kind === 'SETTLE')!.actualCost, 300);
    const evidence = f.kernel.store.atomic(tx => tx.list('evidence_records'));
    assert.ok(evidence.some(record => record.evidenceType === 'PLANNING_MODEL_RESPONSE') && evidence.some(record => record.evidenceType === 'MODEL_USAGE_RECORD'));
    assert.ok(evidence.every(record => record.projectId === f.project.id && record.attemptId === undefined && record.taskId === undefined));
    // No Task or Attempt is invented for planning.
    assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts')).length, 0);
  }
  finally { f.close(); }
});

test('an unconfirmed Planner usage stays UNKNOWN and is never resent or priced', async () => {
  const f = fixture(unknown);
  try {
    await assert.rejects(f.service.generate('produce the plan', 'auto/plan-proposal/unknown'), (error: unknown) => (error as { code?: string }).code === 'PLANNING_OPERATION_UNKNOWN');
    const operations = f.kernel.store.atomic(tx => tx.list('external_operations'));
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.status, 'UNKNOWN');
    const reservation = f.kernel.store.atomic(tx => tx.get('budget_reservations', operations[0]!.reservationId!));
    assert.equal(reservation.status, 'UNKNOWN');
    assert.equal(reservation.actualCost, null);
    const ledger = f.budget.ledger();
    assert.deepEqual(ledger.map(entry => entry.kind).sort(), ['RESERVE', 'UNKNOWN']);
    assert.ok(ledger.every(entry => entry.actualCost === null && entry.taskId === undefined && entry.attemptId === undefined));
  }
  finally { f.close(); }
});
