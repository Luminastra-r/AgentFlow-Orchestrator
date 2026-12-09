import { runtimeHardeningSql } from './migrations/008-runtime-hardening.js';
import { runtimeSecuritySql } from './migrations/007-runtime-security.js';
import { meteringSql } from './migrations/006-model-metering.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ensure } from '../../../domain/errors.js';
import { coreSql } from './migrations/001-core.js';
import { eventSql } from './migrations/002-events.js';
import { executionSql } from './migrations/003-execution.js';
import { modelGatewaySql } from './migrations/005-model-gateway.js';
import { agentSql } from './migrations/004-agents.js';
import { roleContextSql } from './migrations/009-role-context.js';
import { workspaceFenceSql } from './migrations/010-workspace-fence.js';
import { planningMeteringSql } from './migrations/011-planning-metering.js';
import { hostLeaseSql } from './migrations/012-host-lease.js';

export interface Migration { readonly version: number; readonly name: string; readonly sql: string }
const immutableTables = ['events', 'task_state_transitions', 'task_acceptances', 'command_receipts'];
const immutableSql = immutableTables.map(t => `CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;`).join('\n');
export const migrations: readonly Migration[] = [{ version: 1, name: 'core', sql: coreSql + immutableSql }, { version: 2, name: 'durable-events', sql: eventSql }, { version: 3, name: 'execution-governance', sql: executionSql }, { version: 4, name: 'agent-adapters', sql: agentSql }, { version: 5, name: 'model-gateway', sql: modelGatewaySql }, {version:6,name:'model-metering',sql:meteringSql}, {version:7,name:'runtime-security',sql:runtimeSecuritySql}, {version:8,name:'runtime-hardening',sql:runtimeHardeningSql}, {version:9,name:'role-context-contracts',sql:roleContextSql}];
// Explicit opt-in while workspace fencing is not yet wired into the host.
export const acceptanceMigrations: readonly Migration[] = [...migrations, {version:10,name:'workspace-fence',sql:workspaceFenceSql}, {version:11,name:'planning-metering',sql:planningMeteringSql}, {version:12,name:'host-lease',sql:hostLeaseSql}];

/** Read-only schema admission for hosts that opt into acceptance features.
 * Upgrades remain explicit; this function never changes the database. */
export function assertAcceptanceSchema(db: DatabaseSync): void {
  const migration = acceptanceMigrations[10]!;
  const row = db.prepare('SELECT name,checksum FROM schema_migrations WHERE version=11').get();
  ensure(row?.name === migration.name && row.checksum === checksum(migration.sql), 'ACCEPTANCE_SCHEMA_REQUIRED', 'Explicit acceptance migration 011 is required');
  const leaseMigration = acceptanceMigrations[11]!;
  const leaseRow = db.prepare('SELECT name,checksum FROM schema_migrations WHERE version=12').get();
  ensure(leaseRow?.name === leaseMigration.name && leaseRow.checksum === checksum(leaseMigration.sql), 'ACCEPTANCE_SCHEMA_REQUIRED', 'Explicit host lease migration 012 is required');
}

export function openDatabase(path: string, busyTimeoutMs = 2000): DatabaseSync {
  ensure(Number.isInteger(busyTimeoutMs) && busyTimeoutMs >= 0 && busyTimeoutMs <= 60000, 'INVALID_TIMEOUT', 'Invalid busy timeout');
  // SQLite creates the database file but never its parent directory. The read-only
  // commands (`status`, `report`, `pause`, ...) open the database before any state
  // exists, so a not-yet-created data root must not surface as a raw
  // `unable to open database file` (errcode 14) instead of the STATE_MISSING hint.
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`);
    ensure(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1, 'SQLITE_CONFIGURATION', 'Foreign keys must be enabled');
    ensure(path === ':memory:' || db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal', 'SQLITE_CONFIGURATION', 'WAL mode required for file databases');
    return db;
  } catch (error) { db.close(); throw error; }
}
export function migrate(db: DatabaseSync, source: readonly Migration[] = migrations): void {
  const ordered = [...source].sort((a, b) => a.version - b.version);
  ensure(new Set(ordered.map(m => m.version)).size === ordered.length && ordered.every((m, i) => m.version === i + 1), 'INVALID_MIGRATIONS', 'Migrations must form a contiguous version sequence');
  // Table rebuilds (the SQLite 12-step procedure) need foreign-key enforcement
  // to be off while the parent table is replaced. The whole migration still
  // commits atomically and every reference is re-checked before COMMIT.
  const enforced = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1;
  if (enforced) db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
      const applied = db.prepare('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all();
      ensure(applied.length <= ordered.length, 'SCHEMA_TOO_NEW', 'Database is newer than this application');
      for (const [index, row] of applied.entries()) {
        ensure(row.version === index + 1, 'MIGRATION_DRIFT', 'Applied migration history contains a gap');
        const m = ordered.find(item => item.version === row.version);
        ensure(m && m.name === row.name && checksum(m.sql) === row.checksum, 'MIGRATION_DRIFT', 'Applied migration was modified or removed');
      }
      for (const m of ordered.slice(applied.length)) {
        db.exec(m.sql);
        db.prepare('INSERT INTO schema_migrations VALUES (?,?,?,?)').run(m.version, m.name, checksum(m.sql), new Date().toISOString());
      }
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      ensure(violations.length === 0, 'MIGRATION_FOREIGN_KEY', 'Migration would leave foreign-key violations');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { if (enforced) db.exec('PRAGMA foreign_keys=ON'); }
}
function checksum(sql: string): string { return createHash('sha256').update(sql).digest('hex'); }

