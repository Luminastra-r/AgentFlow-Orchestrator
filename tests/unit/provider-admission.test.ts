import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { admitDshCredential, admitDshModel, validateDshBillingAuthorization } from '../../src/domain/agents/provider-admission.js';
import { admitCredentialForRuntime } from '../../src/application/agents/provider-admission.js';
import { DshLiveDispatchGuard } from '../../src/application/agents/live-guard.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import type { DshRuntimeConfig } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';

const now = '2026-11-08T00:00:00.000Z';

function dshRuntime(home: string, patchPath?: string): DshRuntimeConfig {
  return { executable: process.execPath, entry: process.execPath, dshHome: home, profile: 'acp', permissionMode: 'read-only', versionProbeMs: 1000, ...(patchPath ? { patchPath } : {}) };
}

function billing(overrides: Record<string, unknown> = {}) {
  return {
    authorization_id: 'phase4b-billing', project_id: randomUUID(), provider: 'deepseek-official', model: 'deepseek-flash',
    approved_model_value: '["deepseek-official","deepseek-flash"]', credential_route: 'API_KEY_ENV', credential_reference: 'AGENTFLOW_DSH_API_KEY',
    max_live_calls: 1, max_provider_requests_per_prompt: 3, max_prompt_bytes: 262144, max_estimated_units: 10,
    external_account_limit_reference: 'ACCOUNT_LIMIT', budget_enforcement: 'EXTERNAL_ACCOUNT_LIMIT_ATTESTED', budget_enforcement_reference: 'ACCOUNT_LIMIT', approved_by: 'test-owner', expires_at: '2026-12-31T00:00:00.000Z', ...overrides,
  };
}

test('API key admission never returns the secret and fails closed when missing or malformed', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-cred-'));
  const present = admitDshCredential({ route: 'API_KEY_ENV', reference: 'AGENTFLOW_DSH_API_KEY', account_login_attested: false }, { AGENTFLOW_DSH_API_KEY: 'sk-test-value' }, home);
  assert.equal(present.status, 'PRESENT');
  assert.equal(present.source, 'PROCESS_ENV');
  assert.equal('value' in present, false);
  assert.equal(admitDshCredential({ route: 'API_KEY_ENV', reference: 'AGENTFLOW_DSH_API_KEY', account_login_attested: false }, {}, home).status, 'MISSING');
  assert.equal(admitDshCredential({ route: 'API_KEY_ENV', reference: 'AGENTFLOW_DSH_API_KEY', account_login_attested: false }, { AGENTFLOW_DSH_API_KEY: 'line\nbreak' }, home).status, 'INVALID');
});

test('account admission requires an isolated existing reference and a human attestation', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-account-')), state = join(home, 'account-state');
  mkdirSync(state);
  assert.equal(admitDshCredential({ route: 'DSH_ACCOUNT', reference: 'isolated-account', account_state_reference: state, account_login_attested: false }, {}, home).status, 'ACCOUNT_REFERENCE_PRESENT');
  assert.equal(admitDshCredential({ route: 'DSH_ACCOUNT', reference: 'isolated-account', account_state_reference: state, account_login_attested: true }, {}, home).status, 'ACCOUNT_ATTESTED_UNVERIFIED');
  assert.throws(() => admitDshCredential({ route: 'DSH_ACCOUNT', reference: 'isolated-account', account_state_reference: join(tmpdir(), 'outside'), account_login_attested: true }, {}, home), /inside the isolated DSH home/);
});

test('credential route is bound to the actual isolated patch configuration', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-route-')), patch = join(home, 'patch.yml');
  writeFileSync(patch, `- id: acp\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n- id: llm-deepseek\n  config:\n    apiKeyEnv: AGENTFLOW_DSH_API_KEY\n`, 'utf8');
  const ok = admitCredentialForRuntime({ runtime: dshRuntime(home, patch), credential: { route: 'API_KEY_ENV', reference: 'AGENTFLOW_DSH_API_KEY', account_login_attested: false }, env: { AGENTFLOW_DSH_API_KEY: 'sk-test' } });
  assert.equal(ok.admission.status, 'PRESENT');
  assert.equal(ok.env?.name, 'AGENTFLOW_DSH_API_KEY');
  const mismatch = admitCredentialForRuntime({ runtime: dshRuntime(home, patch), credential: { route: 'API_KEY_ENV', reference: 'OTHER_KEY', account_login_attested: false }, env: { OTHER_KEY: 'sk-test' } });
  assert.equal(mismatch.admission.status, 'ROUTE_MISMATCH');
});

test('a pi-ai OpenAI-compatible route binds its own apiKeyEnv and rejects another credential reference', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-pi-route-')), patch = join(home, 'patch.yml');
  writeFileSync(patch, [
    '- id: acp',
    '  config:',
    '    provider: thirdparty',
    '    model: vendor-model',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      thirdparty:',
    '        api: openai-completions',
    '        baseURL: https://api.thirdparty.example/v1',
    '        apiKeyEnv: THIRD_PARTY_API_KEY',
    '        models:',
    '          - id: vendor-model',
    '            maxTokens: 1024',
    '',
  ].join('\n'), 'utf8');
  const ok = admitCredentialForRuntime({ runtime: dshRuntime(home, patch), credential: { route: 'API_KEY_ENV', reference: 'THIRD_PARTY_API_KEY', account_login_attested: false }, env: { THIRD_PARTY_API_KEY: 'sk-test' } });
  assert.equal(ok.admission.status, 'PRESENT');
  assert.equal(ok.provider_route, 'thirdparty');
  assert.equal(ok.env?.name, 'THIRD_PARTY_API_KEY');
  const mismatch = admitCredentialForRuntime({ runtime: dshRuntime(home, patch), credential: { route: 'API_KEY_ENV', reference: 'OPENAI_API_KEY', account_login_attested: false }, env: { OPENAI_API_KEY: 'sk-test' } });
  assert.equal(mismatch.admission.status, 'ROUTE_MISMATCH');
});

test('model admission must match the ACP session catalog and provider/model value', () => {
  const config = { configOptions: [{ id: 'model', category: 'model', currentValue: '["deepseek-official","deepseek-flash"]', options: [{ group: 'DeepSeek', name: 'DeepSeek', options: [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }] }] }] };
  assert.equal(admitDshModel(config, { provider: 'deepseek-official', model: 'deepseek-flash', approved_model_value: '["deepseek-official","deepseek-flash"]' }).status, 'ADMITTED');
  assert.equal(admitDshModel(config, { provider: 'deepseek-official', model: 'deepseek-v4-pro', approved_model_value: '["deepseek-official","deepseek-v4-pro"]' }).status, 'NOT_ADVERTISED');
  assert.equal(admitDshModel({ configOptions: [] }, { provider: 'deepseek-official', model: 'deepseek-flash', approved_model_value: '["deepseek-official","deepseek-flash"]' }).status, 'NOT_ADVERTISED');
});

test('billing authorization rejects expiry and unsafe caps', () => {
  assert.throws(() => validateDshBillingAuthorization(billing({ expires_at: '2026-11-07T00:00:00.000Z' }), now), /expired/);
  assert.throws(() => validateDshBillingAuthorization(billing({ max_live_calls: 0 }), now), /greater than or equal to 1|Too small/);
});

test('the live dispatch guard requires billing, admitted credential/model and prompt bounds before a prompt seat', () => {
  const root = mkdtempSync(join(tmpdir(), 'af-guard-')), project = randomUUID();
  const live = {
    authorization_id: 'phase4b-live', project_id: project, approved_provider: 'deepseek-official', approved_model: 'deepseek-flash',
    approved_model_value: '["deepseek-official","deepseek-flash"]', mode: 'READ_ONLY' as const, allowed_tools: ['read'], allowed_paths: [root],
    allowed_commands: [], allow_network: false, workspace_alias: 'canary', max_live_calls: 1, max_estimated_units: 1,
    external_account_limit_reference: 'ACCOUNT_LIMIT', approved_by: 'owner', expires_at: '2026-12-31T00:00:00.000Z',
  };
  const credential = { route: 'API_KEY_ENV' as const, reference: 'AGENTFLOW_DSH_API_KEY', status: 'PRESENT' as const, source: 'PROCESS_ENV' as const, detail: 'present' };
  const model = { status: 'ADMITTED' as const, requested_model_value: live.approved_model_value, advertised_values: [live.approved_model_value], provider: live.approved_provider, model: live.approved_model, source: 'ACP_SESSION_CONFIG' as const };
  const tx = { get: () => ({ projectId: project, id: 'attempt-1' }), list: () => [] } as unknown as Parameters<DshLiveDispatchGuard['authorizeIn']>[0];
  const input = { projectId: project, workspaceAlias: 'canary', workspaceRoot: root, profileDefaultModel: live.approved_model_value, attemptId: 'attempt-1', promptBytes: 100 };
  const noBilling = new DshLiveDispatchGuard(live, runtime);
  assert.throws(() => noBilling.authorizeIn(tx, input), /billing authorization/);
  const guard = new DshLiveDispatchGuard(live, runtime, { authorization: billing({ project_id: project, credential_reference: 'AGENTFLOW_DSH_API_KEY' }), credential, model });
  guard.authorizeIn(tx, input);
  const bounded = new DshLiveDispatchGuard(live, runtime, { authorization: billing({ project_id: project, max_prompt_bytes: 50 }), credential, model });
  assert.throws(() => bounded.authorizeIn(tx, input), /approved byte bound/);
  const missing = new DshLiveDispatchGuard(live, runtime, { authorization: billing({ project_id: project }), credential: { ...credential, status: 'MISSING' as const, source: 'NONE' as const }, model });
  assert.throws(() => missing.authorizeIn(tx, input), /not admitted/);
  const unadmitted = new DshLiveDispatchGuard(live, runtime, { authorization: billing({ project_id: project }), credential, model: { ...model, status: 'NOT_ADVERTISED' as const, advertised_values: [] } });
  assert.throws(() => unadmitted.authorizeIn(tx, input), /not admitted/);
  const unattested = new DshLiveDispatchGuard(live, runtime, { authorization: billing({ project_id: project, budget_enforcement: 'UNATTESTED' }), credential, model });
  assert.throws(() => unattested.authorizeIn(tx, input), /attested external account/);
});
