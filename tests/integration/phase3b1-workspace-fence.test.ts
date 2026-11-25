import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fixture } from '../fixtures/helpers.js';
import { openDatabase, migrate, migrations, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { WorkspaceFence } from '../../src/infrastructure/persistence/sqlite/workspace-fence.js';

const schema = `CREATE TABLE IF NOT EXISTS workspace_fences (identity TEXT PRIMARY KEY, generation INTEGER NOT NULL, owner TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('HELD','QUARANTINED','RELEASED')), updated_at TEXT NOT NULL) STRICT`;
test('workspace fence serializes independent processes and survives owner crash', {timeout:15000}, async t => {
  const f = fixture(t); f.db.exec(schema);
  const moduleUrl = pathToFileURL(resolve('dist/src/infrastructure/persistence/sqlite/workspace-fence.js')).href;
  const script = `const {DatabaseSync}=await import('node:sqlite');const {WorkspaceFence}=await import(${JSON.stringify(moduleUrl)});const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA busy_timeout=5000');try{new WorkspaceFence(db).acquire(process.argv[2],process.argv[3]);process.exit(0)}catch{process.exit(7)}`;
  const child = (owner: string) => new Promise<number | null>((accept, reject) => { const cp=spawn(process.execPath,['--input-type=module','-e',script,f.path,f.directory,owner],{stdio:'ignore',windowsHide:true}); cp.on('error',reject); cp.on('exit',accept); });
  const results = await Promise.all([child('a'), child('b')]);
  assert.deepEqual([...results].sort(), [0,7]);
  const fence = new WorkspaceFence(f.db);
  assert.throws(() => fence.acquire(f.directory, 'c'), /held|quarantined/i);
  const reopened = openDatabase(f.path); t.after(() => reopened.close());
  assert.throws(() => new WorkspaceFence(reopened).acquire(f.directory, 'd'), /held|quarantined/i);
});

test('workspace tokens fence stale owners and quarantine never expires', t => {
  const f = fixture(t); f.db.exec(schema); const fence = new WorkspaceFence(f.db);
  const old = fence.acquire(f.directory, 'owner'); fence.release(old);
  const current = fence.acquire(f.directory, 'owner'); assert.equal(current.generation, old.generation + 1);
  fence.assertHeldForPath(current, f.directory);
  assert.throws(() => fence.assertHeldForPath(old, f.directory), /not current/i);
  assert.throws(() => fence.release(old), /not current/i);
  fence.quarantine(current);
  assert.throws(() => fence.acquire(f.directory, 'other'), /held|quarantined/i);
  assert.throws(() => fence.release(current), /not current/i);
});

test('parent and child workspaces cannot be held together in the same database', t => {
  const f = fixture(t); f.db.exec(schema); const fence = new WorkspaceFence(f.db);
  const child = join(f.directory, 'nested');
  mkdirSync(child);
  const parentToken = fence.acquire(f.directory, 'parent');
  assert.throws(() => fence.acquire(child, 'child'), /held|quarantined/i);
  fence.release(parentToken);
  const childToken = fence.acquire(child, 'child');
  assert.throws(() => fence.acquire(f.directory, 'parent'), /held|quarantined/i);
  fence.release(childToken);
});

test('migrations 010-012 upgrade an existing version 009 database idempotently', t => {
  const f = fixture(t);
  const db = openDatabase(join(f.directory, 'legacy-009.db'));
  t.after(() => db.close());
  migrate(db, migrations.slice(0, 9));
  const checksums = db.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
  migrate(db, acceptanceMigrations);
  migrate(db, acceptanceMigrations);
  assert.deepEqual(db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=9 ORDER BY version').all(), checksums);
  assert.equal(db.prepare('SELECT count(*) AS n FROM schema_migrations').get()?.n, acceptanceMigrations.length);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const fence = new WorkspaceFence(db);
  assert.equal(fence.acquire(f.directory, 'upgrade-test').generation, 1);
});
