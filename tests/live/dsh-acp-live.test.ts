import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DeepSeekHarnessAdapter } from '../../src/infrastructure/adapters/deepseek-harness/adapter.js';
import { createDshAcpPeer, probeDshVersion, DshRuntimeConfigSchema } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import type { AgentProfile } from '../../src/domain/agents/models.js';

const configPath = process.env.PHASE4A_DSH_CONFIG;
test('real DSH ACP session lifecycle through the AgentFlow adapter', { skip: configPath ? false : 'PHASE4A_DSH_CONFIG is not set' }, async t => {
  const parsed = JSON.parse(readFileSync(resolve(configPath!), 'utf8')) as { runtime?: unknown }, input = DshRuntimeConfigSchema.parse(parsed.runtime ?? parsed);
  const { version } = await probeDshVersion(input);
  const peer = await createDshAcpPeer(input, { cwd: process.cwd() });
  const adapter = new DeepSeekHarnessAdapter(peer, runtime, 30000, 'REAL_DSH');
  t.after(() => adapter.dispose());
  try {
    const capabilities = await adapter.initialize();
    assert.ok(capabilities.some(c => c.name === 'session_creation' && c.support === 'SUPPORTED'));
    const profile = { agentPreset: null, defaultModel: null, timeoutPolicy: { requestMs: 30000, cancelMs: 5000 } } as unknown as AgentProfile;
    const created = await adapter.createSession({ cwd: process.cwd(), profile });
    assert.equal((await adapter.getSession(created.externalSessionId)).status, 'OPEN');
    const closed = await adapter.closeSession(created.externalSessionId);
    assert.equal(closed.confirmed, true);
    const resumed = await adapter.resumeSession({ externalSessionId: created.externalSessionId, cwd: process.cwd(), profile });
    assert.equal(resumed.externalSessionId, created.externalSessionId);
    assert.equal((await adapter.closeSession(created.externalSessionId)).confirmed, true);
    const probed = await adapter.probeSession?.(created.externalSessionId, new AbortController().signal);
    assert.equal(probed?.status, 'CLOSED');
    assert.equal(probed?.source, 'REMOTE_QUERY');
    assert.ok(version.length > 0);
    assert.equal(adapter.usageObservability.billableTokensAvailable, false);
  }
  finally {
    peer.close();
  }
});

test('real DSH process exit is detected as UNKNOWN and never as success', { skip: configPath ? false : 'PHASE4A_DSH_CONFIG is not set' }, async t => {
  const parsed = JSON.parse(readFileSync(resolve(configPath!), 'utf8')) as { runtime?: unknown }, input = DshRuntimeConfigSchema.parse(parsed.runtime ?? parsed);
  let pid = 0;
  const peer = await createDshAcpPeer(input, { cwd: process.cwd(), onSpawn: receipt => { pid = receipt.pid; } });
  const adapter = new DeepSeekHarnessAdapter(peer, runtime, 30000, 'REAL_DSH');
  t.after(() => adapter.dispose());
  await adapter.initialize();
  const created = await adapter.createSession({ cwd: process.cwd(), profile: { agentPreset: null, defaultModel: null, timeoutPolicy: { requestMs: 30000, cancelMs: 5000 } } as unknown as AgentProfile });
  assert.ok(pid > 0);
  process.kill(pid, 'SIGTERM');
  const deadline = performance.now() + 5000;
  while (!peer.exitInfo.closed && performance.now() < deadline)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10));
  assert.equal(peer.exitInfo.closed, true);
  assert.equal(peer.exitInfo.reason, 'EXIT');
  assert.equal((await adapter.getSession(created.externalSessionId)).status, 'UNKNOWN');
  assert.equal(await adapter.probeHealth(), 'UNAVAILABLE');
});
