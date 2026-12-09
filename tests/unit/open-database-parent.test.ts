import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../../src/infrastructure/persistence/sqlite/database.js';

test('install-E: openDatabase creates a missing parent directory instead of failing with errcode 14', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-open-'));
  const parent = join(dir, 'data-root', 'nested');
  const path = join(parent, 'agentflow.db');
  try {
    assert.equal(existsSync(parent), false, 'precondition: the data root does not exist yet');
    const db = openDatabase(path, 5000);
    try {
      db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY)');
      assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    } finally { db.close(); }
    assert.equal(existsSync(path), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});