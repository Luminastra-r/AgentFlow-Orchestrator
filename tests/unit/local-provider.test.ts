import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dump } from 'js-yaml';
import { startLocalProviderServer, writeLocalProviderPatch, inspectLocalProviderPatch, assertLoopbackBaseUrl, LOCAL_DISABLED_TOOL_ROWS } from '../../src/application/canary/local-provider.js';
import { LiveDshAuthorizationSchema, validateLiveAuthorization } from '../../src/domain/agents/live-execution.js';
import { LOCAL_TEST_CREDENTIAL_ENV, LOCAL_TEST_CREDENTIAL_VALUE } from '../../src/domain/agents/provider-admission.js';
import { DshLiveDispatchGuard } from '../../src/application/agents/live-guard.js';
import { DshRuntimeConfigSchema } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { runtime } from '../../src/infrastructure/runtime.js';

const requestBody = (extra: Record<string, unknown> = {}) => JSON.stringify({ model: 'deepseek-flash', max_tokens: 512, stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [{ name: 'read', description: 'read', input_schema: { type: 'object' } }], ...extra });

test('loopback fixture serves deterministic text, tool, and bounded error responses', async t => {
  const server = await startLocalProviderServer({ steps: [{ kind: 'tool', name: 'read', input: { file_path: 'src/math.ts' } }, { kind: 'text', text: 'analysis complete' }], maxRequests: 4 });
  t.after(() => server.close());
  const headers = { 'content-type': 'application/json', 'x-api-key': LOCAL_TEST_CREDENTIAL_VALUE };
  const first = await fetch(`${server.base_url}/v1/messages`, { method: 'POST', headers, body: requestBody() });
  assert.equal(first.status, 200);
  const firstBody = await first.text();
  assert.match(firstBody, /content_block_start/);
  assert.match(firstBody, /"name":"read"/);
  assert.match(firstBody, /message_stop/);
  const second = await fetch(`${server.base_url}/v1/messages`, { method: 'POST', headers, body: requestBody({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_local_1', content: [{ type: 'text', text: 'ok' }] }] }] }) });
  assert.match(await second.text(), /analysis complete/);
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[0]?.model, 'deepseek-flash');
  assert.equal(server.requests[0]?.max_tokens, 512);
  assert.deepEqual(server.requests[0]?.tool_names, ['read']);
  assert.equal(server.requests[1]?.tool_result_count, 1);
  assert.equal(server.requests[0]?.api_key_matches, true);
});

test('loopback fixture rejects a foreign credential and a request over its cap', async t => {
  const server = await startLocalProviderServer({ steps: [{ kind: 'text', text: 'ok' }], maxRequests: 1 });
  t.after(() => server.close());
  const wrong = await fetch(`${server.base_url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'sk-real-looking' }, body: requestBody() });
  assert.equal(wrong.status, 401);
  assert.equal(server.unauthorized_requests, 1);
  const headers = { 'content-type': 'application/json', 'x-api-key': LOCAL_TEST_CREDENTIAL_VALUE };
  assert.equal((await fetch(`${server.base_url}/v1/messages`, { method: 'POST', headers, body: requestBody() })).status, 200);
  assert.equal((await fetch(`${server.base_url}/v1/messages`, { method: 'POST', headers, body: requestBody() })).status, 429);
  assert.equal(server.over_cap_requests, 1);
});

test('local provider patch is loopback-only, retry-bounded, and tamper-evident', () => {
  const directory = mkdtempSync(join(tmpdir(), 'af-local-provider-'));
  try {
    const patchPath = join(directory, 'acp-local.patch.yml');
    const runtimeConfig = DshRuntimeConfigSchema.parse({ executable: process.execPath, entry: process.execPath, dshHome: directory, permissionMode: 'read-only', versionProbeMs: 1000 });
    const proof = writeLocalProviderPatch({ runtime: runtimeConfig, patchPath, baseUrl: 'http://127.0.0.1:34567/anthropic', retryMaxAttempts: 1 });
    assert.equal(proof.base_url, 'http://127.0.0.1:34567/anthropic');
    assert.equal(proof.permission_mode, 'read-only');
    assert.deepEqual(proof.retry_policy, { mode: 'normal', max_retries: 1 });
    assert.equal(proof.max_output_tokens, 512);
    assert.match(proof.patch_sha256, /^[a-f0-9]{64}$/);
    assert.equal(inspectLocalProviderPatch({ ...runtimeConfig, patchPath }).patch_sha256, proof.patch_sha256);
    assert.throws(() => writeLocalProviderPatch({ runtime: runtimeConfig, patchPath: join(directory, 'public.patch.yml'), baseUrl: 'https://api.deepseek.com/anthropic' }), /plain HTTP on an explicit 127\.0\.0\.1 port/);
    const rows = [{ id: 'acp', config: { provider: 'deepseek-official', model: 'deepseek-flash' } }, { id: 'llm-deepseek', config: { apiKeyEnv: LOCAL_TEST_CREDENTIAL_ENV, baseURL: 'http://127.0.0.1:34567/anthropic', maxTokens: 512, thinking: 'disabled', reasoningEffort: 'off', retryPolicy: { mode: 'normal', maxRetries: 5 }, models: [{ id: 'deepseek-flash', maxTokens: 512 }] } }, ...LOCAL_DISABLED_TOOL_ROWS.map(id => ({ id, disabled: true }))];
    writeFileSync(patchPath, dump(rows), 'utf8');
    assert.throws(() => inspectLocalProviderPatch({ ...runtimeConfig, patchPath }), /bounded retry count/);
  }
  finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a local test channel is explicit, loopback-only, and never carries a paid billing authorization', () => {
  const authorization = {
    authorization_id: 'local-test', project_id: randomUUID(), approved_provider: 'deepseek-official', approved_model: 'deepseek-flash',
    approved_model_value: '["deepseek-official","deepseek-flash"]', mode: 'READ_ONLY' as const, allowed_tools: ['read'], allowed_paths: [tmpdir()],
    allowed_commands: [], allow_network: false, workspace_alias: 'canary', max_live_calls: 1, max_estimated_units: 5,
    external_account_limit_reference: 'LOOPBACK', approved_by: 'test-owner', expires_at: '2026-12-31T00:00:00.000Z',
  };
  const scope = { base_url: 'http://127.0.0.1:45678/anthropic', provider: 'deepseek-official', model: 'deepseek-flash', credential_reference: LOCAL_TEST_CREDENTIAL_ENV, patch_sha256: 'a'.repeat(64), max_provider_requests_per_prompt: 4 } as const;
  const proof = { channel: 'LOCAL_PROVIDER_TEST' as const, base_url: scope.base_url, provider: scope.provider, model: scope.model, credential_reference: scope.credential_reference, patch_sha256: scope.patch_sha256, permission_mode: 'read-only' as const, retry_policy: { mode: 'normal' as const, max_retries: 0 as const }, max_output_tokens: 512, model_catalog: [{ id: 'deepseek-flash', max_tokens: 512 }], disabled_tools: [...LOCAL_DISABLED_TOOL_ROWS] };
  assert.throws(() => validateLiveAuthorization({ ...authorization, execution_channel: 'LOCAL_PROVIDER_TEST' }, runtime.now()), /loopback provider scope/);
  assert.throws(() => validateLiveAuthorization({ ...authorization, execution_channel: 'LOCAL_PROVIDER_TEST', local_provider_test: { ...scope, base_url: 'https://api.deepseek.com/anthropic' } }, runtime.now()), /127\.0\.0\.1/);
  assert.throws(() => validateLiveAuthorization({ ...authorization, local_provider_test: scope }, runtime.now()), /requires the LOCAL_PROVIDER_TEST/);
  assert.throws(() => validateLiveAuthorization({ ...authorization, execution_channel: 'LOCAL_PROVIDER_TEST', local_provider_test: { ...scope, base_url: 'https://api.deepseek.com/anthropic' }, allow_network: true }, runtime.now()), /127\.0\.0\.1|network/);
  const parsed = LiveDshAuthorizationSchema.parse({ ...authorization, execution_channel: 'LOCAL_PROVIDER_TEST', local_provider_test: scope });
  assert.equal(new DshLiveDispatchGuard(parsed, runtime, undefined, proof).localTest?.patch_sha256, proof.patch_sha256);
  const otherProof = { ...proof, patch_sha256: 'b'.repeat(64) };
  assert.throws(() => new DshLiveDispatchGuard(parsed, runtime, undefined, otherProof), /patch hash/);
  assert.throws(() => new DshLiveDispatchGuard(parsed, runtime, undefined, undefined), /overlay proof/);
  assert.throws(() => new DshLiveDispatchGuard(parsed, runtime, { authorization: {}, credential: { route: 'API_KEY_ENV', reference: 'DEEPSEEK_API_KEY', status: 'PRESENT', source: 'PROCESS_ENV', detail: 'test' }, model: { status: 'ADMITTED', requested_model_value: '["deepseek-official","deepseek-flash"]', advertised_values: [], provider: 'deepseek-official', model: 'deepseek-flash', source: 'ACP_SESSION_CONFIG' } }, proof), /cannot also carry a paid billing authorization/);
  assert.equal(assertLoopbackBaseUrl('http://127.0.0.1:9999/'), 'http://127.0.0.1:9999');
});
