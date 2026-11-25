export const executionSql = `
CREATE TABLE task_attempts(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 task_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.taskId')) STORED NOT NULL REFERENCES tasks(id),
 plan_version_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.planVersionId')) STORED NOT NULL,
 attempt_number INTEGER GENERATED ALWAYS AS(json_extract(data,'$.attemptNumber')) STORED NOT NULL,
 FOREIGN KEY(task_id,plan_version_id) REFERENCES tasks(id,plan_version_id), UNIQUE(task_id,attempt_number), UNIQUE(id,task_id), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE execution_heads(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 task_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.taskId')) STORED NOT NULL UNIQUE REFERENCES tasks(id),
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED NOT NULL,
 generation INTEGER GENERATED ALWAYS AS(json_extract(data,'$.generation')) STORED NOT NULL,
 FOREIGN KEY(attempt_id,task_id) REFERENCES task_attempts(id,task_id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE external_operations(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED NOT NULL REFERENCES task_attempts(id),
 provider TEXT GENERATED ALWAYS AS(json_extract(data,'$.provider')) STORED NOT NULL,
 idempotency_key TEXT GENERATED ALWAYS AS(json_extract(data,'$.idempotencyKey')) STORED NOT NULL,
 dispatch_token INTEGER GENERATED ALWAYS AS(json_extract(data,'$.dispatchToken')) STORED NOT NULL,
 UNIQUE(provider,idempotency_key), UNIQUE(id,attempt_id), CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE evidence_records(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 project_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 task_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.taskId')) STORED NOT NULL,
 plan_version_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.planVersionId')) STORED NOT NULL,
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED NOT NULL,
 operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.operationId')) STORED,
 FOREIGN KEY(task_id,plan_version_id) REFERENCES tasks(id,plan_version_id), FOREIGN KEY(attempt_id,task_id) REFERENCES task_attempts(id,task_id),
 FOREIGN KEY(operation_id,attempt_id) REFERENCES external_operations(id,attempt_id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE pricing_snapshots(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 provider TEXT GENERATED ALWAYS AS(json_extract(data,'$.provider')) STORED NOT NULL,
 model_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.modelId')) STORED NOT NULL,
 version TEXT GENERATED ALWAYS AS(json_extract(data,'$.pricingVersion')) STORED NOT NULL,
 UNIQUE(provider,model_id,version),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE budget_accounts(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 project_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 parent_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.parentId')) STORED REFERENCES budget_accounts(id),
 scope TEXT GENERATED ALWAYS AS(json_extract(data,'$.scope')) STORED NOT NULL,
 scope_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.scopeId')) STORED NOT NULL,
 currency TEXT GENERATED ALWAYS AS(json_extract(data,'$.currency')) STORED NOT NULL,
 UNIQUE(project_id,scope,scope_id,currency), CHECK(json_extract(data,'$.hardLimit')>=0),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE budget_reservations(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.operationId')) STORED NOT NULL REFERENCES external_operations(id),
 round INTEGER GENERATED ALWAYS AS(json_extract(data,'$.round')) STORED NOT NULL,
 UNIQUE(operation_id,round),CHECK(json_extract(data,'$.amount')>=0),CHECK(json_extract(data,'$.id') IS id),
 CHECK((json_extract(data,'$.status')='SETTLED' AND json_extract(data,'$.actualCost') IS NOT NULL) OR
 (json_extract(data,'$.status')<>'SETTLED' AND json_extract(data,'$.actualCost') IS NULL))) STRICT;
CREATE TABLE budget_ledger_entries(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 reservation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.reservationId')) STORED NOT NULL REFERENCES budget_reservations(id),
 kind TEXT GENERATED ALWAYS AS(json_extract(data,'$.kind')) STORED NOT NULL,
 CHECK(json_extract(data,'$.actualCost') IS NULL OR json_extract(data,'$.actualCost')>=0),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE UNIQUE INDEX ledger_once ON budget_ledger_entries(reservation_id,kind);
CREATE TABLE operation_reconciliations(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.operationId')) STORED NOT NULL REFERENCES external_operations(id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE execution_gate_results(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED NOT NULL REFERENCES task_attempts(id),
 task_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.taskId')) STORED NOT NULL REFERENCES tasks(id),
 acceptance_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.acceptanceId')) STORED UNIQUE,
 CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE incident_contexts(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.attemptId')) STORED NOT NULL REFERENCES task_attempts(id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE INDEX operations_attempt ON external_operations(attempt_id);
CREATE INDEX evidence_attempt ON evidence_records(attempt_id);
CREATE TRIGGER head_fencing BEFORE UPDATE ON execution_heads WHEN NEW.generation<=OLD.generation
 BEGIN SELECT RAISE(ABORT,'Execution generation must advance'); END;
CREATE TRIGGER operation_fencing BEFORE UPDATE ON external_operations WHEN NEW.dispatch_token<OLD.dispatch_token
 BEGIN SELECT RAISE(ABORT,'Operation token cannot regress'); END;
CREATE TRIGGER managed_task_gate BEFORE UPDATE ON tasks WHEN NEW.status='COMPLETED' AND OLD.status<>'COMPLETED' AND json_type(OLD.data,'$.spec.executionContract') IS NOT NULL
 BEGIN SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM execution_gate_results g JOIN execution_heads h ON h.attempt_id=g.attempt_id
 WHERE g.task_id=NEW.id AND g.acceptance_id=NEW.acceptance_id AND json_extract(g.data,'$.status')='ACCEPTED'
 AND json_extract(g.data,'$.checkedTaskVersion')=json_extract(OLD.data,'$.rowVersion') AND h.task_id=NEW.id
 AND h.attempt_id=json_extract(NEW.data,'$.execution.attemptId')) THEN RAISE(ABORT,'Execution evidence gate required') END; END;
${['pricing_snapshots','budget_accounts','budget_ledger_entries','operation_reconciliations','execution_gate_results','incident_contexts'].map(t=>`
CREATE TRIGGER ${t}_immutable_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT,'Append-only execution record'); END;
CREATE TRIGGER ${t}_immutable_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT,'Append-only execution record'); END;`).join('\n')}
CREATE TRIGGER evidence_identity BEFORE UPDATE ON evidence_records WHEN json_remove(NEW.data,'$.verificationStatus','$.verifiedAt','$.rowVersion','$.updatedAt') IS NOT json_remove(OLD.data,'$.verificationStatus','$.verifiedAt','$.rowVersion','$.updatedAt')
 BEGIN SELECT RAISE(ABORT,'Evidence content is immutable'); END;
CREATE TRIGGER attempt_identity BEFORE UPDATE ON task_attempts WHEN
 json_remove(NEW.data,'$.status','$.startedAt','$.endedAt','$.failureReason','$.agentAdapterId','$.agentSessionId','$.rowVersion','$.updatedAt') IS NOT
 json_remove(OLD.data,'$.status','$.startedAt','$.endedAt','$.failureReason','$.agentAdapterId','$.agentSessionId','$.rowVersion','$.updatedAt')
 BEGIN SELECT RAISE(ABORT,'Attempt identity is immutable'); END;
CREATE TRIGGER operation_identity BEFORE UPDATE ON external_operations WHEN
 json_remove(NEW.data,'$.status','$.dispatchStartedAt','$.acknowledgedAt','$.completedAt','$.externalOperationId','$.reconciliationStatus','$.errorCode','$.errorMessage','$.dispatchCount','$.dispatchToken','$.dispatchLeaseExpiresAt','$.reservationId','$.rowVersion','$.updatedAt') IS NOT
 json_remove(OLD.data,'$.status','$.dispatchStartedAt','$.acknowledgedAt','$.completedAt','$.externalOperationId','$.reconciliationStatus','$.errorCode','$.errorMessage','$.dispatchCount','$.dispatchToken','$.dispatchLeaseExpiresAt','$.reservationId','$.rowVersion','$.updatedAt')
 BEGIN SELECT RAISE(ABORT,'Operation request identity is immutable'); END;
CREATE TRIGGER reservation_identity BEFORE UPDATE ON budget_reservations WHEN
 json_remove(NEW.data,'$.status','$.actualCost','$.rowVersion','$.updatedAt') IS NOT json_remove(OLD.data,'$.status','$.actualCost','$.rowVersion','$.updatedAt') OR json_extract(OLD.data,'$.status')='SETTLED'
 BEGIN SELECT RAISE(ABORT,'Reservation identity and settled cost are immutable'); END;
${['task_attempts','external_operations','execution_heads','evidence_records','budget_reservations'].map(t=>`
CREATE TRIGGER ${t}_retain BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT,'Execution history cannot be deleted'); END;`).join('\n')}
`;
