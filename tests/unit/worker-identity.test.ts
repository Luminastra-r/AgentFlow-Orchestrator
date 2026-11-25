import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { launchWorkerProcess } from '../../src/infrastructure/security/worker-identity.js';

/**
 * 5C-A7..A10: the cross-principal launch handshake.
 *
 * CreateProcessWithLogonW itself cannot run without a provisioned Worker account,
 * so this covers everything either side of it: the job handoff, the one-time
 * token handshake, the byte bridge and every fail-closed path. The OS call itself
 * is exercised by `scripts/security/phase5c-probe.mjs` on a provisioned machine.
 */
/** Windows keeps a directory busy while a detached child still holds it as cwd,
 * so cleanup retries instead of masking a real assertion failure. */
async function cleanup(root: string): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 150)); }
  }
}

function stageWorkerRoot(options: { secret?: boolean; bootstrap?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'af-worker-'));
  const home = join(root, 'home'), jobs = join(root, 'jobs'), secrets = join(root, 'secrets');
  for (const directory of [home, jobs, secrets]) mkdirSync(directory, { recursive: true });
  const secretFile = join(secrets, 'worker-credential.dpapi');
  if (options.secret !== false) writeFileSync(secretFile, Buffer.from('sealed-placeholder').toString('base64'));
  const identity = {
    user: 'AgentFlowWorker',
    secretFile,
    python: process.execPath,
    bootstrap: options.bootstrap ?? join(process.cwd(), 'scripts', 'security', 'worker-bootstrap.mjs'),
    nodeExe: process.execPath,
    homeDir: home,
    jobsDir: jobs,
    launcher: join(process.cwd(), 'tests', 'fixtures', 'phase5c-fake-launcher.mjs'),
    handshakeTimeoutMs: 15000,
  };
  return { root, identity, home };
}

test('5C-A7: a Worker started through the launcher authenticates and its bytes bridge both ways', async () => {
  const staged = stageWorkerRoot();
  try {
    const echoPeer = join(process.cwd(), 'tests', 'fixtures', 'phase5c-echo-peer.mjs');
    const launched = await launchWorkerProcess(staged.identity, {
      cwd: staged.home,
      executable: process.execPath,
      arguments: [echoPeer],
      environment: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', PATH: process.env.PATH ?? '' },
    });
    try {
      assert.ok(launched.workerPid > 0, 'the launcher must report the child pid');
      const received = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no bytes returned across the bridge')), 15000);
        launched.transport.onData((chunk) => { clearTimeout(timer); resolve(chunk.toString('utf8')); });
        launched.transport.onClose(() => { clearTimeout(timer); reject(new Error('bridge closed before echoing')); });
        launched.transport.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'probe-1', method: 'session/new', params: { cwd: staged.home } })}\n`);
      });
      const parsed = JSON.parse(received.trim()) as { id: string; result: { echo: string } };
      assert.equal(parsed.id, 'probe-1');
      assert.equal(parsed.result.echo, 'session/new');
    }
    finally { launched.close(); }
  } finally { await cleanup(staged.root); }
});

test('5C-A8: the job files are removed after the handshake, so the token cannot be replayed', async () => {
  const staged = stageWorkerRoot();
  try {
    const echoPeer = join(process.cwd(), 'tests', 'fixtures', 'phase5c-echo-peer.mjs');
    const launched = await launchWorkerProcess(staged.identity, {
      cwd: staged.home, executable: process.execPath, arguments: [echoPeer], environment: {},
    });
    launched.close();
    const { readdirSync } = await import('node:fs');
    assert.equal(readdirSync(staged.identity.jobsDir).length, 0, 'one-time job files must not survive the handshake');
  } finally { await cleanup(staged.root); }
});

test('5C-A9: a Worker that presents the wrong token never gets a channel', async () => {
  const badBootstrap = join(process.cwd(), 'tests', 'fixtures', 'phase5c-bad-token-bootstrap.mjs');
  const staged = stageWorkerRoot({ bootstrap: badBootstrap });
  try {
    await assert.rejects(
      launchWorkerProcess({ ...staged.identity, handshakeTimeoutMs: 4000 }, {
        cwd: staged.home, executable: process.execPath, arguments: [], environment: {},
      }),
      (error: unknown) => (error as { code?: string }).code === 'WORKER_HANDSHAKE_TIMEOUT',
    );
  } finally { await cleanup(staged.root); }
});

test('5C-A10: a missing credential seal refuses to launch anything at all', async () => {
  const staged = stageWorkerRoot({ secret: false });
  try {
    await assert.rejects(
      launchWorkerProcess(staged.identity, { cwd: staged.home, executable: process.execPath, arguments: [], environment: {} }),
      (error: unknown) => (error as { code?: string }).code === 'WORKER_SECRET_MISSING',
    );
  } finally { await cleanup(staged.root); }
});
