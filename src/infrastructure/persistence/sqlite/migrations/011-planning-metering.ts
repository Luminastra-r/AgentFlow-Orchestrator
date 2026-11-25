/**
 * Phase 4C-3C: project-scoped planning attribution.
 *
 * A real Planner call happens before any Task or Attempt exists, yet its cost
 * must land in the same Operation / Reservation / Ledger tables as Builder
 * work. This migration relaxes only the attempt ownership of three append-only
 * execution tables and adds an explicit `projectId` relationship to operations:
 *
 *  - external_operations: attempt_id becomes optional; a project-scoped operation
 *    carries projectId instead and must not carry an attemptId.
 *  - evidence_records: planVersionId/taskId/attemptId become optional for
 *    project-scoped provider evidence; task evidence keeps all three.
 *  - budget_ledger_entries: taskId/attemptId become optional; projectId is
 *    still mandatory. The ledger itself is not duplicated.
 *
 * No row is dropped and every existing task-scoped row keeps its identity.
 * Foreign-key checks are deferred until COMMIT because the three tables are
 * rebuilt in place while other tables reference them by name.
 */
export const planningMeteringSql = `
CREATE TABLE external_operations_new(
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED REFERENCES task_attempts(id),
 project_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.projectId')) STORED REFERENCES projects(id),
 provider TEXT GENERATED ALWAYS AS(json_extract(data,'$.provider')) STORED NOT NULL,
 idempotency_key TEXT GENERATED ALWAYS AS(json_extract(data,'$.idempotencyKey')) STORED NOT NULL,
 dispatch_token INTEGER GENERATED ALWAYS AS(json_extract(data,'$.dispatchToken')) STORED NOT NULL,
 UNIQUE(provider,idempotency_key), UNIQUE(id,attempt_id), CHECK(json_extract(data,'$.id') IS id),
 CHECK((attempt_id IS NULL) != (project_id IS NULL))) STRICT;
INSERT INTO external_operations_new(id,data) SELECT id,data FROM external_operations;
DROP TABLE external_operations;
ALTER TABLE external_operations_new RENAME TO external_operations;
CREATE INDEX operations_attempt ON external_operations(attempt_id);
CREATE TRIGGER operation_fencing BEFORE UPDATE ON external_operations WHEN NEW.dispatch_token<OLD.dispatch_token
 BEGIN SELECT RAISE(ABORT,'Operation token cannot regress'); END;
CREATE TRIGGER operation_identity BEFORE UPDATE ON external_operations WHEN
 json_remove(NEW.data,'$.status','$.dispatchStartedAt','$.acknowledgedAt','$.completedAt','$.externalOperationId','$.reconciliationStatus','$.errorCode','$.errorMessage','$.dispatchCount','$.dispatchToken','$.dispatchLeaseExpiresAt','$.reservationId','$.rowVersion','$.updatedAt','$.firstTokenAt','$.usageReceivedAt','$.lastObservedAt') IS NOT
 json_remove(OLD.data,'$.status','$.dispatchStartedAt','$.acknowledgedAt','$.completedAt','$.externalOperationId','$.reconciliationStatus','$.errorCode','$.errorMessage','$.dispatchCount','$.dispatchToken','$.dispatchLeaseExpiresAt','$.reservationId','$.rowVersion','$.updatedAt','$.firstTokenAt','$.usageReceivedAt','$.lastObservedAt')
 BEGIN SELECT RAISE(ABORT,'Operation request identity is immutable'); END;

CREATE TABLE evidence_records_new(
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 project_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 task_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.taskId')) STORED,
 plan_version_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.planVersionId')) STORED,
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED,
 operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.operationId')) STORED,
 FOREIGN KEY(task_id,plan_version_id) REFERENCES tasks(id,plan_version_id),
 FOREIGN KEY(attempt_id,task_id) REFERENCES task_attempts(id,task_id),
 FOREIGN KEY(operation_id) REFERENCES external_operations(id),
 FOREIGN KEY(operation_id,attempt_id) REFERENCES external_operations(id,attempt_id),
 CHECK(json_extract(data,'$.id') IS id),
 CHECK((attempt_id IS NULL AND task_id IS NULL AND plan_version_id IS NULL) OR
       (attempt_id IS NOT NULL AND task_id IS NOT NULL AND plan_version_id IS NOT NULL))) STRICT;
INSERT INTO evidence_records_new(id,data) SELECT id,data FROM evidence_records;
DROP TABLE evidence_records;
ALTER TABLE evidence_records_new RENAME TO evidence_records;
CREATE INDEX evidence_attempt ON evidence_records(attempt_id);
CREATE TRIGGER evidence_identity BEFORE UPDATE ON evidence_records WHEN json_remove(NEW.data,'$.verificationStatus','$.verifiedAt','$.rowVersion','$.updatedAt') IS NOT json_remove(OLD.data,'$.verificationStatus','$.verifiedAt','$.rowVersion','$.updatedAt')
 BEGIN SELECT RAISE(ABORT,'Evidence content is immutable'); END;
CREATE TRIGGER evidence_retain BEFORE DELETE ON evidence_records BEGIN SELECT RAISE(ABORT,'Execution history cannot be deleted'); END;

CREATE TABLE budget_ledger_entries_new(
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 reservation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.reservationId')) STORED NOT NULL REFERENCES budget_reservations(id),
 kind TEXT GENERATED ALWAYS AS(json_extract(data,'$.kind')) STORED NOT NULL,
 task_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.taskId')) STORED,
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED,
 CHECK(json_extract(data,'$.actualCost') IS NULL OR json_extract(data,'$.actualCost')>=0),CHECK(json_extract(data,'$.id') IS id)) STRICT;
INSERT INTO budget_ledger_entries_new(id,data) SELECT id,data FROM budget_ledger_entries;
DROP TABLE budget_ledger_entries;
ALTER TABLE budget_ledger_entries_new RENAME TO budget_ledger_entries;
CREATE UNIQUE INDEX ledger_once ON budget_ledger_entries(reservation_id,kind);
CREATE TRIGGER budget_ledger_entries_immutable_update BEFORE UPDATE ON budget_ledger_entries BEGIN SELECT RAISE(ABORT,'Append-only execution record'); END;
CREATE TRIGGER budget_ledger_entries_immutable_delete BEFORE DELETE ON budget_ledger_entries BEGIN SELECT RAISE(ABORT,'Append-only execution record'); END;
`;
