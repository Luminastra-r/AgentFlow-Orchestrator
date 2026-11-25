import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixture } from '../fixtures/helpers.js';
import { openDatabase, migrate, acceptanceMigrations, assertAcceptanceSchema } from '../../src/infrastructure/persistence/sqlite/database.js';

test('acceptance schema requires an explicit checksum-verified upgrade', t => {
  const f = fixture(t);
  assert.throws(() => assertAcceptanceSchema(f.db), /migration 011/i);
  const db = openDatabase(join(f.directory, 'acceptance.db')); t.after(() => db.close());
  migrate(db, acceptanceMigrations);
  assert.doesNotThrow(() => assertAcceptanceSchema(db));
  db.prepare("UPDATE schema_migrations SET checksum=? WHERE version=11").run('bad');
  assert.throws(() => assertAcceptanceSchema(db), /migration 011/i);
});
