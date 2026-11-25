import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { HostLeaseService } from '../../src/application/autonomy/host-lease.js';

/**
 * 5C-D1..D6: real two-process Host lease contention.
 *
 * Each participant is an independently spawned `node` process holding its own
 * SQLite connection to the same database file. Nothing here is simulated with
 * two objects in one process.
 */
const processScript = join(process.cwd(), 'dist', 'tests', 'fixtures', 'phase5c-lease-process.js');

interface LeaseOutcome {
  pid: number;
  hostInstanceId: string;
  mode: string;
  acquired: boolean;
  generation?: number;
  code?: string;
  holder?: string | null;
  renewals?: number;
  released?: boolean;
  reacquire?: { acquired: boolean; generation: number | null };
}

function runLease(dbPath: string, projectId: string, mode: string, holdMs = 0, instanceId?: string): Promise<{ code: number | null; outcome: LeaseOutcome }> {
  return new Promise((resolve, reject) => {
    const args = [processScript, dbPath, projectId, mode, String(holdMs)];
    if (instanceId) args.push(instanceId);
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('exit', code => {
      try { resolve({ code, outcome: JSON.parse(stdout.trim()) as LeaseOutcome }); }
      catch { reject(new Error(`lease process produced no JSON (code=${code}): ${stderr.slice(0, 300)}`)); }
    });
  });
}

function prepareDatabase(directory: string): { dbPath: string; projectId: string } {
  const dbPath = join(directory, 'lease.db');
  const db = openDatabase(dbPath, 20000);
  migrate(db, acceptanceMigrations);
  db.close();
  return { dbPath, projectId: randomUUID() };
}

test('5C-D1: a second real Host process cannot take a live lease', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'af-dual-host-'));
  try {
    const { dbPath, projectId } = prepareDatabase(directory);
    const holder = runLease(dbPath, projectId, 'hold', 6000);
    // Give the holder time to commit its row, then contend from a real process.
    await new Promise(resolve => setTimeout(resolve, 1200));
    const contender = await runLease(dbPath, projectId, 'try');
    assert.equal(contender.outcome.acquired, false, 'a second process must not acquire a live lease');
    assert.equal(contender.outcome.code, 'HOST_LEASE_HELD');
    assert.notEqual(contender.outcome.pid, undefined);
    const held = await holder;
    assert.equal(held.outcome.acquired, true);
    assert.equal(held.outcome.released, true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('5C-D2: after the holder releases, a new real process can take over', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'af-dual-takeover-'));
  try {
    const { dbPath, projectId } = prepareDatabase(directory);
    const first = await runLease(dbPath, projectId, 'try');
    assert.equal(first.outcome.acquired, true);
    assert.equal(first.outcome.released, true);
    const second = await runLease(dbPath, projectId, 'try');
    assert.equal(second.outcome.acquired, true, 'a released lease must be acquirable by another process');
    assert.notEqual(second.outcome.pid, first.outcome.pid);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('5C-D3: an expired lease is taken over and the previous owner can no longer renew or release it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'af-dual-expiry-'));
  try {
    const { dbPath, projectId } = prepareDatabase(directory);
    // The previous Host "crashed": it still holds generation 1 in memory and its
    // row is expired on disk.
    const db = openDatabase(dbPath, 20000);
    const stale = new HostLeaseService(db, { projectId, hostInstanceId: 'stale-host', ttlMs: 5000 });
    const seeded = stale.acquire();
    assert.equal(seeded.acquired, true);
    if (seeded.acquired) assert.equal(seeded.generation, 1);
    db.prepare('UPDATE host_leases SET expires_at = ? WHERE project_id = ?')
      .run(new Date(Date.now() - 60000).toISOString(), projectId);

    const successorPromise = runLease(dbPath, projectId, 'peek', 3500);
    await new Promise(resolve => setTimeout(resolve, 1500));

    // The stale owner must not be able to extend or delete the new owner's row.
    assert.equal(stale.renew(), false, 'an expired generation must not renew');
    assert.equal(stale.release(), false, 'a stale owner must not delete another owner lease');
    const row = db.prepare('SELECT host_instance_id, generation FROM host_leases WHERE project_id = ?').get(projectId) as { host_instance_id: string; generation: number } | undefined;
    assert.ok(row !== undefined, 'the successor lease must still exist after the stale release attempt');
    assert.notEqual(row!.host_instance_id, 'stale-host', 'the previous owner must not be restored');

    const successor = await successorPromise;
    assert.equal(successor.outcome.acquired, true, 'an expired lease must be reclaimable');
    assert.ok((successor.outcome.generation ?? 0) >= 2, 'takeover must advance the generation');
    db.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('5C-D4: re-acquiring from the same instance is idempotent and never creates a second owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'af-dual-idempotent-'));
  try {
    const { dbPath, projectId } = prepareDatabase(directory);
    const instance = randomUUID();
    const first = await runLease(dbPath, projectId, 'try', 0, instance);
    assert.equal(first.outcome.acquired, true);
    assert.equal(first.outcome.reacquire?.acquired, true);
    assert.equal(first.outcome.reacquire?.generation, first.outcome.generation, 'the same instance must keep its generation');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
