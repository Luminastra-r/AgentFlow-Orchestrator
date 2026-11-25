import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Core, openDatabase, migrate, migrations, SqliteUnitOfWork, runtime, PlanVersionSchema } from '../../src/index.js';
import { activeFixture, fixture, snapshot } from '../fixtures/helpers.js';

function child(path: string, mode: string, taskId?: string): ChildProcess {
  return fork(new URL('../fixtures/process-worker.js', import.meta.url), [path, mode, ...(taskId ? [taskId] : [])], { silent: true });
}
async function message(cp: ChildProcess): Promise<unknown> {
  return Promise.race([
    once(cp, 'message').then(([value]: unknown[]) => value),
    once(cp, 'exit').then(([code]: unknown[]) => { throw new Error(`Child exited before message: ${String(code)}`); }),
  ]);
}
test('SQLite actual runtime, WAL, FULL sync and foreign keys are enabled', t => {
  const { db } = fixture(t);
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 2);
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(db.prepare('SELECT sqlite_version() v').get()?.v);
});
test('migrations run once and checksums detect drift', t => {
  const { db } = fixture(t);
  const before = db.prepare('SELECT * FROM schema_migrations').all();
  migrate(db); assert.deepEqual(db.prepare('SELECT * FROM schema_migrations').all(), before);
  const first = migrations[0]; assert.ok(first);
  assert.throws(() => migrate(db, [{ ...first, sql: first.sql + '\n-- changed' }, ...migrations.slice(1)]), /modified/);
  assert.deepEqual(db.prepare('SELECT * FROM schema_migrations').all(), before);
});
test('failed migration rolls back DDL and ledger and can be retried on the same database', t => {
  const { db, path } = fixture(t);
  const failed = { version: migrations.length + 1, name: 'second', sql: 'CREATE TABLE recovered(id TEXT PRIMARY KEY); INSERT INTO missing VALUES(1);' };
  assert.throws(() => migrate(db, [...migrations, failed]), /missing/);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='recovered'").get()?.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations').get()?.n, migrations.length);
  const second = openDatabase(path); t.after(() => second.close());
  migrate(second, [...migrations, { version: migrations.length + 1, name: 'second', sql: 'CREATE TABLE recovered(id TEXT PRIMARY KEY);' }]);
  assert.equal(second.prepare('SELECT count(*) n FROM schema_migrations').get()?.n, migrations.length + 1);
  assert.throws(() => migrate(second), /newer/);
});
test('database rejects invalid foreign keys, direct status edits and duplicate dependencies', t => {
  const { db, core, version } = activeFixture(t);
  const task = core.tasks(version.id)[0]; assert.ok(task);
  assert.throws(() => db.prepare("UPDATE tasks SET data=json_set(data,'$.status','READY','$.rowVersion',2) WHERE id=?").run(task.id), /history/);
  const edge = db.prepare('SELECT * FROM task_dependencies LIMIT 1').get(); assert.ok(edge);
  assert.throws(() => db.prepare('INSERT INTO task_dependencies VALUES (?,?,?,?)').run(version.id, runtime.id(), task.id, 'task_completed'));
  assert.throws(() => db.prepare('INSERT INTO task_dependencies VALUES (?,?,?,?)').run(version.id, String(edge.predecessor_id), String(edge.successor_id), 'task_completed'));
  const data = JSON.stringify({ ...core.getPlan(task.planId), projectId: runtime.id() });
  assert.throws(() => db.prepare('UPDATE plans SET data=? WHERE id=?').run(data, task.planId), /FOREIGN KEY/);
});
test('cross-version task links and cross-plan active pointers fail at the database boundary', t => {
  const { db, core, plan, project, version } = activeFixture(t, ['A']);
  const otherPlan = core.createPlan(project.id, 'Other', 'other-plan');
  const other = core.createVersion(otherPlan.id, null, snapshot(['B']), 'other-version');
  const taskA = core.tasks(version.id)[0], taskB = core.tasks(other.id)[0]; assert.ok(taskA && taskB);
  assert.throws(() => db.prepare('INSERT INTO task_dependencies VALUES (?,?,?,?)').run(other.id, taskA.id, taskB.id, 'task_completed'), /FOREIGN KEY/);
  assert.throws(() => db.prepare("UPDATE plans SET data=json_set(data,'$.activeVersionId',?) WHERE id=?").run(other.id, plan.id), /FOREIGN KEY/);
});
test('approved versions, task definitions, history and events resist overwrite/delete', t => {
  const { db, core, uow, version } = activeFixture(t, ['A']);
  const v = core.getVersion(version.id);
  assert.throws(() => uow.transaction(r => r.versions.replace(PlanVersionSchema.parse({ ...v, rowVersion: v.rowVersion + 1 }), v.rowVersion)), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM plan_versions WHERE id=?').run(v.id), /immutable/);
  const task = core.tasks(v.id)[0]; assert.ok(task);
  assert.throws(() => db.prepare("UPDATE tasks SET data=json_set(data,'$.spec.title','forged') WHERE id=?").run(task.id), /immutable/);
  core.refreshReadiness(v.id, 'ready');
  for (const table of ['events', 'task_state_transitions', 'command_receipts']) {
    assert.throws(() => db.exec(`UPDATE ${table} SET ${table === 'command_receipts' ? "result='null'" : 'data=data'}`), /Append-only/);
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /Append-only/);
  }
});
test('temporary database isolation and reopen preserve records', t => {
  const a = fixture(t), b = fixture(t); assert.notEqual(a.path, b.path);
  const p = a.core.createProject({ name: 'Persistent', repositoryPath: 'D:\\test' }, 'persistent');
  assert.equal(b.core.events().length, 0);
  const reopened = openDatabase(a.path); t.after(() => reopened.close()); migrate(reopened);
  const core = new Core(new SqliteUnitOfWork(reopened), runtime);
  assert.equal(core.getProject(p.id).name, p.name); assert.deepEqual(core.events(), a.core.events());
});
test('WAL reader sees committed snapshot while another connection holds uncommitted writes', t => {
  const { db, path, core } = fixture(t);
  const p = core.createProject({ name: 'Before', repositoryPath: 'D:\\wal' }, 'wal');
  const reader = openDatabase(path); t.after(() => reader.close());
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE projects SET data=json_set(data,'$.name','After') WHERE id=?").run(p.id);
    assert.equal(reader.prepare("SELECT json_extract(data,'$.name') name FROM projects WHERE id=?").get(p.id)?.name, 'Before');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  assert.equal(reader.prepare("SELECT json_extract(data,'$.name') name FROM projects WHERE id=?").get(p.id)?.name, 'After');
});
test('separate writer is bounded by busy timeout, then same idempotency key succeeds after release', { timeout: 10000 }, async t => {
  const f = fixture(t, 20);
  const cp = child(f.path, 'held-lock'); t.after(() => cp.kill());
  assert.deepEqual(await message(cp), { kind: 'locked' });
  assert.throws(() => f.core.createProject({ name: 'Competing', repositoryPath: 'D:\\lock' }, 'lock-request'), /locked|busy/i);
  const exited = once(cp, 'exit'); cp.send('release'); await exited;
  const first = f.core.createProject({ name: 'Competing', repositoryPath: 'D:\\lock' }, 'lock-request');
  assert.deepEqual(f.core.createProject({ name: 'Competing', repositoryPath: 'D:\\lock' }, 'lock-request'), first);
  assert.equal(f.core.events().length, 1);
});
test('busy timeout waits for a separate process to commit without dropping a command', { timeout: 10000 }, async t => {
  const f = fixture(t, 2000), cp = child(f.path, 'timed-lock'); t.after(() => cp.kill());
  assert.deepEqual(await message(cp), { kind: 'locked' });
  const exited = once(cp, 'exit');
  const result = f.core.createProject({ name: 'After release', repositoryPath: 'D:\\wait' }, 'wait');
  assert.equal(result.name, 'After release'); await exited;
});
test('committed events and command receipt survive full producer process termination', { timeout: 10000 }, async t => {
  const f = fixture(t), cp = child(f.path, 'committed'); t.after(() => cp.kill());
  const exited = once(cp, 'exit'); await message(cp); await exited;
  const replay = f.core.createProject({ name: 'Child process', repositoryPath: 'D:\\child' }, 'child-project');
  assert.equal(replay.name, 'Child process'); assert.equal(f.core.events().length, 1);
});
test('simultaneous duplicate commands in separate processes produce one business effect', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const a = child(f.path, 'committed'), b = child(f.path, 'committed');
  t.after(() => { a.kill(); b.kill(); });
  const exits = Promise.all([once(a, 'exit'), once(b, 'exit')]);
  const results = await Promise.all([message(a), message(b)]);
  await exits;
  assert.deepEqual(results[0], results[1]);
  assert.equal(f.core.events().length, 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM projects').get()?.n, 1);
});
test('process exit inside transaction rolls back task, history and event; retry uses same database', { timeout: 10000 }, async t => {
  const { core, db, path, version } = activeFixture(t, ['A']);
  const task = core.tasks(version.id)[0]; assert.ok(task);
  const count = core.events().length;
  const cp = child(path, 'crash-transition', task.id); t.after(() => cp.kill());
  const [code] = await once(cp, 'exit'); assert.equal(code, 23);
  assert.equal(core.getTask(task.id).status, 'PENDING'); assert.equal(core.taskHistory(task.id).length, 0);
  assert.equal(core.events().length, count);
  assert.equal(db.prepare("SELECT count(*) n FROM command_receipts WHERE key='crash-retry'").get()?.n, 0);
  assert.equal(core.transition(task.id, 1, 'READY', 'crash injection', {}, 'crash-retry').status, 'READY');
  assert.equal(core.taskHistory(task.id).length, 1);
});
test('domain sources never import SQLite, infrastructure or platform SDKs', () => {
  for (const path of ['src/domain/models.ts', 'src/domain/task/dag.ts', 'src/domain/task/state-machine.ts', 'src/domain/plan/diff.ts']) {
    const source = readFileSync(resolve(path), 'utf8');
    assert.doesNotMatch(source, /from\s+['"].*(?:sqlite|infrastructure|harness|codex|opencode)/i);
  }
});
