import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectFreeProviderPatch, writeFreeProviderPatch } from '../../src/application/canary/free-provider.js';

const input = (directory: string) => ({
  patchPath: join(directory, 'acp-free.patch.yml'), route: 'modelscope', model: 'Qwen/Qwen3.8-27B',
  baseUrl: 'https://api-inference.modelscope.cn/v1', credentialEnv: 'MODELSCOPE_API_KEY',
  standingPermissionMode: 'read-only' as const, maxOutputTokens: 1024,
});

test('a free provider overlay is HTTPS, route-bound, retry-bounded and tool-disabled', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-free-provider-')), spec = input(directory);
  const proof = writeFreeProviderPatch(spec);
  assert.equal(proof.channel, 'FREE_PROVIDER_TEST');
  assert.equal(proof.base_url, 'https://api-inference.modelscope.cn/v1');
  assert.equal(proof.provider, 'modelscope');
  assert.equal(proof.model, 'Qwen/Qwen3.8-27B');
  assert.equal(proof.credential_reference, 'MODELSCOPE_API_KEY');
  assert.equal(proof.permission_mode, 'read-only');
  assert.deepEqual(proof.retry_policy, { mode: 'normal', max_retries: 0 });
  assert.deepEqual(proof.model_catalog, [{ id: 'Qwen/Qwen3.8-27B', max_tokens: 1024 }]);
  assert.match(proof.patch_sha256, /^[a-f0-9]{64}$/);
  assert.ok(proof.disabled_tools.includes('tool-web') && proof.disabled_tools.includes('tool-pwsh') && proof.disabled_tools.includes('tool-subagent'));
  // The overlay never stores a key value and always selects the approved route.
  const bytes = readFileSync(spec.patchPath, 'utf8');
  assert.ok(!bytes.includes('apiKey"') && !bytes.includes('ms-'));
  assert.match(bytes, /apiKeyEnv: MODELSCOPE_API_KEY/);
  assert.match(bytes, /api: openai-completions/);
});

test('a free provider overlay rejects insecure endpoints, foreign credentials, read-write sandboxes and unbounded output', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-free-provider-'));
  assert.throws(() => writeFreeProviderPatch({ ...input(directory), baseUrl: 'http://api-inference.modelscope.cn/v1' }), /plain public HTTPS/);
  assert.throws(() => writeFreeProviderPatch({ ...input(directory), baseUrl: 'https://127.0.0.1/v1' }), /plain public HTTPS/);
  assert.throws(() => writeFreeProviderPatch({ ...input(directory), credentialEnv: 'AGENTFLOW_LOCAL_TEST_KEY' }), /own environment reference/);
  assert.throws(() => writeFreeProviderPatch({ ...input(directory), standingPermissionMode: 'workspace-write' }), /read-only standing sandbox/);
  assert.throws(() => writeFreeProviderPatch({ ...input(directory), maxOutputTokens: 16384 }), /bounded to 4096/);
});

test('a free provider overlay can opt into native update-only patches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-free-provider-')), spec = { ...input(directory), toolFs: { applyPatch: true, write: false } as const, fsObservationPolicy: true };
  const proof = writeFreeProviderPatch(spec);
  assert.match(proof.patch_sha256, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(spec.patchPath, 'utf8');
  assert.match(bytes, /applyPatch: true/);
  assert.match(bytes, /write: false/);
  assert.match(bytes, /fs-observation-policy/);
  // A tampered tool policy no longer matches the approved proof.
  writeFileSync(spec.patchPath, bytes.replace('applyPatch: true', 'applyPatch: false'), 'utf8');
  assert.throws(() => inspectFreeProviderPatch(spec), /tool-fs applyPatch/);
});

test('a tampered free provider overlay cannot produce a matching proof', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-free-provider-')), spec = input(directory);
  writeFreeProviderPatch(spec);
  const bytes = readFileSync(spec.patchPath, 'utf8');
  writeFileSync(spec.patchPath, bytes.replace('apiKeyEnv: MODELSCOPE_API_KEY', 'apiKeyEnv: OTHER_API_KEY'), 'utf8');
  assert.throws(() => inspectFreeProviderPatch(spec), /credential environment differs/);
  writeFileSync(spec.patchPath, bytes.replace(/provider: modelscope/, 'provider: other'), 'utf8');
  assert.throws(() => inspectFreeProviderPatch(spec), /ACP route/);
  writeFileSync(spec.patchPath, bytes.replace('- id: tool-web\n  disabled: true\n', ''), 'utf8');
  assert.throws(() => inspectFreeProviderPatch(spec), /disable/);
});
