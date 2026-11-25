import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectDshRuntime, probeDshVersion } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { StdioJsonRpcPeer } from '../../src/infrastructure/adapters/deepseek-harness/stdio-peer.js';

function fakeRuntime(version = '0.2.2-test') {
  const root = mkdtempSync(join(tmpdir(), 'af-dsh-runtime-')), home = join(root, 'home'), entry = join(root, 'fake-dsh.js');
  mkdirSync(home);
  writeFileSync(entry, `if (process.argv.includes('--version')) { console.log('${version}'); process.exit(0); }\nprocess.exit(2);\n`, 'utf8');
  return { executable: process.execPath, entry, dshHome: home, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: version, versionProbeMs: 5000 };
}

test('runtime inventory binds an absolute entry, home and hash', () => {
  const runtime = fakeRuntime(), inventory = inspectDshRuntime(runtime);
  assert.equal(inventory.config.profile, 'acp');
  assert.match(inventory.entrySha256, /^[a-f0-9]{64}$/);
  assert.equal(inventory.node, process.version);
});

test('runtime inventory rejects shell launchers and relative paths', () => {
  const runtime = fakeRuntime();
  assert.throws(() => inspectDshRuntime({ ...runtime, executable: 'C:\\fake\\dsh.cmd' }), /Shell launchers/);
  assert.throws(() => inspectDshRuntime({ ...runtime, entry: 'relative.js' }), /absolute/);
  assert.throws(() => inspectDshRuntime({ ...runtime, entry: join(runtime.dshHome, 'missing.js') }), /regular file/);
});

test('version probe reads only the declared executable and entry', async () => {
  const runtime = fakeRuntime('0.2.2-canary.1');
  const probed = await probeDshVersion(runtime);
  assert.equal(probed.version, '0.2.2-canary.1');
  await assert.rejects(probeDshVersion({ ...runtime, expectedVersion: '0.2.2-other' }), /DSH_VERSION_MISMATCH/);
});

test('stdio peer rejects unsafe environment names and values before spawning', () => {
  const runtime = fakeRuntime();
  assert.throws(() => new StdioJsonRpcPeer({ executable: runtime.executable, args: [runtime.entry], cwd: runtime.dshHome, env: { 'BAD-KEY': 'x' } }), /Unsafe environment name/);
  assert.throws(() => new StdioJsonRpcPeer({ executable: runtime.executable, args: [runtime.entry], cwd: runtime.dshHome, env: { DSH_HOME: 'line\nbreak' } }), /Unsafe environment value/);
});
