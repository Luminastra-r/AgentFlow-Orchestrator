import assert from 'node:assert/strict';
import test from 'node:test';
import { DshLiveDispatchGuard } from '../../src/application/agents/live-guard.js';
import { AgentFlowConfigSchema, configSkeleton, toHostConfig } from '../../src/agentflow/config.js';

/** A declared free-tier endpoint is a supported live channel (Phase 4E/4F ran
 * on it). The Host must build that authorization and must not demand a billing
 * record when the ACP session advertises its model catalog. */
const MODEL = 'Qwen/Qwen3.5-397B-A17B';
const BASE = 'https://api-inference.modelscope.cn/v1';
const PATCH = 'a'.repeat(64);

const authorization = {
  authorization_id: 'free-e2e', project_id: '11111111-1111-4111-8111-111111111111',
  approved_provider: 'modelscope', approved_model: MODEL, approved_model_value: `["modelscope","${MODEL}"]`,
  mode: 'CONTROLLED_WRITE' as const, allowed_tools: ['read'], allowed_paths: ['D:\\agentflow-e2e\\data'],
  allowed_write_paths: ['src/journal.js'], allowed_commands: [], allow_network: false,
  workspace_alias: 'closure', max_live_calls: 10, max_estimated_units: 1000,
  external_account_limit_reference: 'operator-declared', approved_by: 'rau12',
  expires_at: '2027-01-01T00:00:00.000Z', execution_channel: 'FREE_PROVIDER_TEST' as const,
  free_provider_test: {
    base_url: BASE, provider: 'modelscope', model: MODEL,
    credential_reference: 'MODELSCOPE_API_KEY', patch_sha256: PATCH,
    max_provider_requests_per_prompt: 64, concurrency_limit: 1,
    free_tier_attestation_reference: 'D:/agentflow-e2e/agentflow.config.json#freeTierAttestation',
  },
};

const proof = {
  channel: 'FREE_PROVIDER_TEST' as const, base_url: BASE, provider: 'modelscope', model: MODEL,
  credential_reference: 'MODELSCOPE_API_KEY', patch_sha256: PATCH, permission_mode: 'read-only' as const,
  retry_policy: { mode: 'normal' as const, max_retries: 0 }, max_output_tokens: 16384,
  model_catalog: [{ id: MODEL, max_tokens: 16384 }], disabled_tools: ['tool-web'],
};

const state = {
  version: 1 as const, generatedAt: '2026-11-22T12:00:00.000Z',
  projectId: '11111111-1111-4111-8111-111111111111', planId: '22222222-2222-4222-8222-222222222222',
  planVersionId: '33333333-3333-4333-8333-333333333333', planHash: 'b'.repeat(64),
  repositoryPath: process.cwd(), baseCommit: 'a'.repeat(40),
  worktreesRoot: 'D:\\e2e\\worktrees', integrationRoot: 'D:\\e2e\\integration', integrationBranch: 'agentflow-integration/main',
  roles: { pm: 'r1', planner: 'r2', builder: 'r3', reviewer: 'r4' },
  budgets: { pm: 'b1', planner: 'b2', builder: 'b3', reviewer: 'b4' },
  taskKeys: ['journal-posting'], milestones: [{ key: 'M1', taskKeys: ['journal-posting'] }],
  formal: { contract: {}, coverage: {}, policy: {} },
  expectedPathsByTask: { 'journal-posting': ['src/journal.js'] },
};

test('6C-1: a free-tier live channel advertises its catalog without a billing record', () => {
  const guard = new DshLiveDispatchGuard(authorization as never, { now: () => '2026-11-22T12:00:00.000Z' } as never, undefined, undefined, proof);
  assert.equal(guard.status.execution_channel, 'FREE_PROVIDER_TEST');
  assert.equal(guard.status.free_provider_max_output_tokens, 16384);
  // The ACP catalog arrives after session/new; it must not require paid billing.
  assert.doesNotThrow(() => guard.setModelAdmission({ status: 'ADMITTED', provider: 'modelscope', model: MODEL, approved_model_value: `["modelscope","${MODEL}"]` }));
});

test('6C-2: the channel and its free-tier attestation reach the Host config', () => {
  const config = AgentFlowConfigSchema.parse({ ...configSkeleton(), executionChannel: 'FREE_PROVIDER_TEST', freeTierAttestation: 'ModelScope free inference quota; operator declaration' });
  const host = toHostConfig(config, state);
  assert.equal(host.executionChannel, 'FREE_PROVIDER_TEST');
  assert.equal(host.freeTierAttestation, 'ModelScope free inference quota; operator declaration');
  assert.equal(toHostConfig(configSkeleton(), state).executionChannel, 'PAID_PROVIDER');
});
