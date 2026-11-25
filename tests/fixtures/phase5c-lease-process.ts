// A real, separate OS process used to prove multi-Host safety.
//
// Two instances of this file are started as independent `node` processes against
// one SQLite database. Proving single-ownership with two objects inside one
// process would not demonstrate anything about real Hosts, so this file never
// runs inside the test process.
//
// Usage: node phase5c-lease-process.js <dbPath> <projectId> <mode> [holdMs] [instanceId]
//   mode: hold   acquire, keep renewing for holdMs, then release
//         try    acquire once and report the outcome
//         stale  acquire with an already-expired lease window to force takeover
import { randomUUID } from 'node:crypto';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { HostLeaseService } from '../../src/application/autonomy/host-lease.js';

const [dbPath, projectId, mode, holdRaw, instanceRaw] = process.argv.slice(2);
if (!dbPath || !projectId || !mode) {
  process.stdout.write(JSON.stringify({ ok: false, error: 'USAGE' }));
  process.exit(2);
}
const holdMs = Number(holdRaw ?? '0');
const hostInstanceId = instanceRaw ?? randomUUID();
const db = openDatabase(dbPath, 20000);
migrate(db, acceptanceMigrations);

const lease = new HostLeaseService(db, { projectId, hostInstanceId, ttlMs: 5000, heartbeatMs: 500 });
const acquire = lease.acquire();
const out: Record<string, unknown> = {
  pid: process.pid,
  hostInstanceId,
  mode,
  acquired: acquire.acquired,
  ...(acquire.acquired
    ? { generation: acquire.generation, expiresAt: acquire.expiresAt }
    : { code: acquire.code, holder: acquire.holder, generation: acquire.generation }),
  // A second acquisition by the *same* instance must be idempotent, never a
  // second owner.
  reacquire: (() => { const again = lease.acquire(); return { acquired: again.acquired, generation: again.acquired ? again.generation : null }; })(),
};

if (acquire.acquired && (mode === 'hold' || mode === 'peek')) {
  const started = Date.now();
  let renewals = 0;
  while (Date.now() - started < holdMs) {
    await new Promise(resolve => setTimeout(resolve, 400));
    if (lease.renew()) renewals++;
    else break;
  }
  out.renewals = renewals;
  // `peek` keeps the row so the parent can observe the winning generation.
  out.released = mode === 'peek' ? false : lease.release();
}
else if (acquire.acquired) {
  out.released = lease.release();
}
process.stdout.write(JSON.stringify(out));
db.close();
process.exit(acquire.acquired ? 0 : 1);
