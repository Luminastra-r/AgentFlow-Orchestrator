import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { readPlanRejection } from '../../src/host/production-host.js';

/** `agentflow run` reads this gate before it builds anything. The receipt table
 * is (key, fingerprint, result); an earlier query used (id, data) and made every
 * Host start fail with "no such column: data". */
const receipt = (key: string, value: unknown): [string, string, string] => [key, 'fingerprint', JSON.stringify(value)];

test('6B-1: a recorded plan rejection blocks the Host gate', () => {
  const db = openDatabase(':memory:', 5000);
  try {
    migrate(db, acceptanceMigrations);
    const planVersionId = '33333333-3333-4333-8333-333333333333';
    db.prepare('INSERT INTO command_receipts VALUES (?,?,?)').run(...receipt(`plan-rejection/${planVersionId}`, { rejected: true, reason: 'scope too wide', approver_sid: 'S-1-5-21-1' }));
    assert.deepEqual(readPlanRejection(db, planVersionId), { rejected: true, reason: 'scope too wide', approverSid: 'S-1-5-21-1' });
    assert.equal(readPlanRejection(db, '44444444-4444-4444-8444-444444444444'), null);
  } finally { db.close(); }
});

test('6B-2: a non-rejection receipt at the rejection key does not block a run', () => {
  const db = openDatabase(':memory:', 5000);
  try {
    migrate(db, acceptanceMigrations);
    const planVersionId = '55555555-5555-4555-8555-555555555555';
    db.prepare('INSERT INTO command_receipts VALUES (?,?,?)').run(...receipt(`plan-rejection/${planVersionId}`, { rejected: false }));
    assert.equal(readPlanRejection(db, planVersionId), null);
  } finally { db.close(); }
});
