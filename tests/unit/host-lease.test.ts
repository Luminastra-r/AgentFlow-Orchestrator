import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { HostLeaseService } from '../../src/application/autonomy/host-lease.js';

function fixture() {
  const db = openDatabase(':memory:');
  migrate(db, acceptanceMigrations);
  let now = '2026-11-13T12:00:00.000Z';
  const clock = { now: () => now, advance: (ms: number) => { now = new Date(Date.parse(now) + ms).toISOString(); } };
  const make = (hostInstanceId: string) => new HostLeaseService(db, { projectId: '00000000-0000-4000-8000-000000000001', hostInstanceId, ttlMs: 5000, heartbeatMs: 1000, now: clock.now });
  return { db, clock, make };
}

test('5B-B1: only one host may acquire the project lease; same host renews', () => {
  const f = fixture();
  try {
    const a = f.make('host-a'), b = f.make('host-b');
    const first = a.acquire();
    assert.equal(first.acquired, true);
    if (first.acquired) assert.equal(first.generation, 1);
    const rejected = b.acquire();
    assert.equal(rejected.acquired, false);
    if (!rejected.acquired) assert.equal(rejected.code, 'HOST_LEASE_HELD');
    assert.equal(a.renew(), true);
    assert.equal(a.isHeld(), true);
    assert.equal(b.isHeld(), false);
  } finally { f.db.close(); }
});

test('5B-B2: an expired lease is taken over with a new generation; the old owner cannot renew, release or overwrite', () => {
  const f = fixture();
  try {
    const a = f.make('host-a'), b = f.make('host-b');
    const first = a.acquire();
    assert.equal(first.acquired, true);
    f.clock.advance(6000);
    assert.equal(a.isHeld(), false);
    assert.equal(a.renew(), false);
    const takeover = b.acquire();
    assert.equal(takeover.acquired, true);
    if (takeover.acquired) assert.equal(takeover.generation, 2);
    assert.equal(a.release(), false);
    assert.equal(b.isHeld(), true);
    assert.equal(b.renew(), true);
    assert.equal(a.isHeld(), false);
    assert.equal(a.acquire().acquired, false, 'the old host must not steal a live generation');
  } finally { f.db.close(); }
});

test('5B-B3: release removes only the exact owner and generation', () => {
  const f = fixture();
  try {
    const a = f.make('host-a');
    const first = a.acquire();
    assert.equal(first.acquired, true);
    assert.equal(a.release(), true);
    assert.equal(a.isHeld(), false);
    const again = a.acquire();
    assert.equal(again.acquired, true);
    if (again.acquired) assert.equal(again.generation, 1, 'a fresh epoch starts at generation 1 after an explicit release');
    const status = a.status();
    assert.equal(status.held, true);
    assert.equal(status.hostInstanceId, 'host-a');
    assert.equal(status.generation, 1);
  } finally { f.db.close(); }
});

test('5B-B4: a missing migration 012 fails closed', () => {
  const db = openDatabase(':memory:');
  try {
    migrate(db, acceptanceMigrations.slice(0, 11));
    assert.throws(() => new HostLeaseService(db, { projectId: '00000000-0000-4000-8000-000000000001', hostInstanceId: 'host-a', ttlMs: 5000, heartbeatMs: 1000 }), /host lease schema/i);
  } finally { db.close(); }
});
