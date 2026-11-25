import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Core, SqliteUnitOfWork, runtime } from '../../src/index.js';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';

/** Phase 4C-3C adds project-scoped operations by rebuilding three existing
 * tables. This test upgrades a populated v10 database through the real
 * migration and proves every existing task-scoped row keeps its identity. */
test('migration 011 rebuilds populated execution tables without losing task-scoped rows', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-v11-')), db = openDatabase(join(directory, 'core.db'));
  t.after(() => db.close());
  migrate(db, acceptanceMigrations.slice(0, 10));
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const project = core.createProject({ name: 'v11 upgrade', repositoryPath: join(directory, 'repo') }, 'v11-project');
  const plan = core.createPlan(project.id, 'v11 plan', 'v11-plan');
  const version = core.createVersion(plan.id, null, {
    requirements: ['R1'],
    tasks: [{ key: 'legacy', title: 'Legacy task', requirementIds: ['R1'], expectedOutputs: ['a.txt'], requiredChecks: ['c'], reviewerRequired: false }],
    dependencies: [], milestones: [],
  }, 'v11-version');
  const task = core.tasks(version.id)[0]!;
  const attemptId = runtime.id(), operationId = runtime.id(), evidenceId = runtime.id(), reservationId = runtime.id(), ledgerId = runtime.id(), now = runtime.now();
  const attempt = { id: attemptId, taskId: task.id, projectId: project.id, planVersionId: version.id, attemptNumber: 1, executionGeneration: 1, runEpoch: 1, assignedRole: 'builder', agentAdapterId: null, agentSessionId: null, status: 'SUCCEEDED', startedAt: now, endedAt: now, failureReason: null, contractHash: 'a'.repeat(64), rowVersion: 1, createdAt: now, updatedAt: now };
  db.prepare('INSERT INTO task_attempts(id,data) VALUES(?,?)').run(attemptId, JSON.stringify(attempt));
  const operation = { id: operationId, attemptId, operationType: 'MODEL_INVOCATION', provider: 'legacy-provider', modelId: 'legacy-model', idempotencyKey: 'legacy/key', requestFingerprint: 'b'.repeat(64), status: 'SUCCEEDED', dispatchStartedAt: now, acknowledgedAt: now, completedAt: now, externalOperationId: 'provider-1', retrySafety: 'QUERYABLE', reconciliationStatus: null, errorCode: null, errorMessage: null, dispatchCount: 1, maxDispatches: 3, dispatchToken: 1, dispatchLeaseExpiresAt: null, paid: true, pricingSnapshotId: null, reservationId, rowVersion: 1, createdAt: now, updatedAt: now };
  db.prepare('INSERT INTO external_operations(id,data) VALUES(?,?)').run(operationId, JSON.stringify(operation));
  const evidence = { id: evidenceId, projectId: project.id, planVersionId: version.id, taskId: task.id, attemptId, operationId, evidenceType: 'MODEL_USAGE_RECORD', evidenceSource: 'PROVIDER_CONFIRMATION', issuer: 'legacy', verificationStatus: 'UNVERIFIED', storageUri: `${evidenceId}.blob`, contentHash: 'c'.repeat(64), mediaType: 'application/json', fileSize: 2, verifiedAt: null, expiresAt: null, rowVersion: 1, createdAt: now, updatedAt: now };
  db.prepare('INSERT INTO evidence_records(id,data) VALUES(?,?)').run(evidenceId, JSON.stringify(evidence));
  const reservation = { id: reservationId, operationId, accountIds: [runtime.id()], amount: 100, actualCost: null, status: 'HELD', currency: 'USD', pricingSnapshotId: runtime.id(), round: 1, rowVersion: 1, createdAt: now, updatedAt: now };
  db.prepare('INSERT INTO budget_reservations(id,data) VALUES(?,?)').run(reservationId, JSON.stringify(reservation));
  const ledger = { id: ledgerId, reservationId, projectId: project.id, taskId: task.id, attemptId, operationId, modelProvider: 'legacy-provider', modelId: 'legacy-model', inputTokens: 10, outputTokens: 5, cachedTokens: 0, estimatedCost: 100, actualCost: null, currency: 'USD', pricingSnapshotId: runtime.id(), usageStatus: 'ESTIMATED', kind: 'RESERVE', sourceEvidenceId: null, rowVersion: 1, createdAt: now, updatedAt: now };
  db.prepare('INSERT INTO budget_ledger_entries(id,data) VALUES(?,?)').run(ledgerId, JSON.stringify(ledger));

  migrate(db, acceptanceMigrations);

  assert.deepEqual(db.prepare('SELECT id FROM task_attempts').all().map(row => row.id), [attemptId]);
  assert.deepEqual(db.prepare('SELECT id FROM external_operations').all().map(row => row.id), [operationId]);
  assert.deepEqual(db.prepare('SELECT id FROM evidence_records').all().map(row => row.id), [evidenceId]);
  assert.deepEqual(db.prepare('SELECT id FROM budget_reservations').all().map(row => row.id), [reservationId]);
  assert.deepEqual(db.prepare('SELECT id FROM budget_ledger_entries').all().map(row => row.id), [ledgerId]);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');

  const projectOperationId = runtime.id(), projectOperation = { ...operation, id: projectOperationId, operationId: undefined, attemptId: undefined, projectId: project.id, executionRoleId: 'planner', idempotencyKey: 'planning/legacy' };
  void projectOperation.operationId;
  db.prepare('INSERT INTO external_operations(id,data) VALUES(?,?)').run(projectOperationId, JSON.stringify(projectOperation));
  assert.equal(db.prepare('SELECT project_id FROM external_operations WHERE id=?').get(projectOperationId)?.project_id, project.id);
  assert.throws(() => db.prepare('INSERT INTO external_operations(id,data) VALUES(?,?)').run(runtime.id(), JSON.stringify({ ...projectOperation, id: runtime.id(), projectId: project.id, attemptId })), /CHECK/);
  assert.throws(() => db.prepare('INSERT INTO external_operations(id,data) VALUES(?,?)').run(runtime.id(), JSON.stringify({ ...projectOperation, id: runtime.id(), projectId: undefined, attemptId: undefined })), /CHECK/);
});

test('migration disables foreign keys only inside the atomic upgrade and restores them on failure', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-fk-order-')), db = openDatabase(join(directory, 'core.db'));
  t.after(() => db.close());
  migrate(db, acceptanceMigrations.slice(0, 10));
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  migrate(db, acceptanceMigrations);
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  // The probe row violates its FK. It can only be inserted while enforcement is
  // off; the pre-COMMIT foreign_key_check must reject it and roll back the DDL.
  const invalid = { version: acceptanceMigrations.length + 1, name: 'invalid-fk-probe', sql: "CREATE TABLE fk_probe(id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id)); INSERT INTO fk_probe VALUES('x','00000000-0000-4000-8000-000000000000');" };
  assert.throws(() => migrate(db, [...acceptanceMigrations, invalid]), /foreign-key/i);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='fk_probe'").get()?.n, 0);
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations').get()?.n, acceptanceMigrations.length);
});
