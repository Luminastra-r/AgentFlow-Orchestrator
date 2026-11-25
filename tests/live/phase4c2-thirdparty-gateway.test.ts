import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { executionFixture } from '../fixtures/execution-helpers.js';
import { HttpModelProvider, ModelGateway, ModelRegistry, SqliteModelJournal, type ModelProfile, type ModelRequest, type RoleRoute } from '../../src/index.js';

const enabled = process.env.PHASE4C2_MODELSCOPE === '1' && !!process.env.MODELSCOPE_API_KEY;
const model = 'Qwen/Qwen3.8-27B';

test('real ModelScope Qwen chat-completions through AgentFlow ModelGateway, budget and ledger', { skip: enabled ? false : 'PHASE4C2_MODELSCOPE and MODELSCOPE_API_KEY are not set', timeout: 180000 }, async t => {
  const f = executionFixture(t, { model: true, limit: 100000 });
  const provider = new HttpModelProvider({
    id: 'modelscope', kind: 'compatible', protocol: 'chat-completions', base_url: 'https://api-inference.modelscope.cn/v1',
    secret_ref: 'MODELSCOPE_API_KEY', capabilities: { streaming: false, streaming_usage: false, json_object: false, reasoning: false },
  }, reference => process.env[reference]);
  const profile: ModelProfile = {
    model_profile_id: 'modelscope-profile', provider_id: 'modelscope', display_name: 'ModelScope Qwen', model_alias: 'qwen', provider_model_id: model,
    api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: false, reasoning: false },
    pricing_profile_id: 'modelscope-price', enabled: true, quality_rank: 0, timeout_policy: { max_ms: 120000 }, retry_policy: { max_attempts: 1 },
  };
  const route: RoleRoute = { role_id: 'builder', model_profile_id: 'modelscope-profile', policy: 'FIXED_MODEL', fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } };
  const registry = new ModelRegistry([profile], [route]);
  const gateway = new ModelGateway(f.kernel, f.evidence, f.budget, registry, [provider], new SqliteModelJournal(f.db));
  const pricing = f.budget.createPricing({
    provider: 'modelscope', modelId: model, currency: 'USD', unitsPerCurrency: 1000000,
    inputPrice: 2, outputPrice: 5, cachedInputPrice: 1, tokensPerPriceUnit: 1, effectiveAt: f.clock.now(), pricingVersion: 'modelscope-price',
    verification: 'VERIFIED', pricingSource: 'temporary ModelScope free endpoint test',
  }, 'modelscope-price');
  const attempt = f.attempts.create(f.task.id, 'builder', 'modelscope-attempt');
  f.attempts.start(attempt.id, 'modelscope', 'local-session', 'modelscope-start');
  const request: ModelRequest = {
    request_id: randomUUID(), project_id: f.project.id, plan_version_id: f.version.id, task_id: f.task.id, attempt_id: attempt.id,
    role_id: 'builder', messages: [{ role: 'user', content: 'Reply with exactly: OK' }], response_format: 'text',
    max_output_tokens: 64, estimated_input_tokens: 200, timeout: 120000,
  };
  const response = await gateway.invoke(request);
  const spent = f.budget.balance(f.account.id).spent;
  const summary = {
    provider: 'modelscope', model, provider_id: response.provider_id, model_id: response.model_id,
    content: response.response_content, finish_reason: response.finish_reason,
    usage: response.usage, provider_request_id: response.provider_request_id,
    pricing_snapshot_id: pricing.id, budget_spent: spent,
    ledger_entries: f.budget.ledger().length,
  };
  writeFileSync('.test-data/phase4c2/modelscope-gateway-result.json', JSON.stringify(summary, null, 2));
  assert.equal(response.provider_id, 'modelscope');
  assert.equal(response.model_id, model);
  assert.ok(response.response_content.trim().length > 0, 'real model response content');
  assert.equal(response.usage.usage_source, 'PROVIDER_RESPONSE');
  assert.equal(response.usage.usage_status, 'REPORTED');
  assert.ok((response.usage.input_tokens ?? 0) > 0 && (response.usage.output_tokens ?? 0) > 0);
  assert.ok(spent > 0, 'budget settled against real reported usage');
  assert.ok(f.budget.ledger().length > 0);
});
