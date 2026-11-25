export const coreSql = `
CREATE TABLE projects (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 CHECK(json_extract(data,'$.id') IS id), CHECK(json_extract(data,'$.rowVersion') >= 1)
) STRICT;
CREATE TABLE runs (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 UNIQUE(id,project_id), CHECK(json_extract(data,'$.id') IS id)
) STRICT;
CREATE TABLE plans (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 run_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.runId')) STORED NOT NULL UNIQUE,
 active_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.activeVersionId')) STORED,
 FOREIGN KEY(run_id,project_id) REFERENCES runs(id,project_id),
 FOREIGN KEY(active_version_id,id) REFERENCES plan_versions(id,plan_id) DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(id,run_id,project_id), CHECK(json_extract(data,'$.id') IS id)
) STRICT;
CREATE TABLE plan_versions (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 plan_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.planId')) STORED NOT NULL REFERENCES plans(id),
 version INTEGER GENERATED ALWAYS AS (json_extract(data,'$.version')) STORED NOT NULL CHECK(version > 0),
 parent_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.parentVersionId')) STORED,
 status TEXT GENERATED ALWAYS AS (json_extract(data,'$.status')) STORED NOT NULL CHECK(status IN ('DRAFT','APPROVED')),
 UNIQUE(plan_id,version), UNIQUE(id,plan_id),
 FOREIGN KEY(parent_version_id,plan_id) REFERENCES plan_versions(id,plan_id),
 CHECK(json_extract(data,'$.id') IS id),
 CHECK((status='DRAFT' AND json_extract(data,'$.approval') IS NULL) OR
       (status='APPROVED' AND json_extract(data,'$.approval.contentHash') IS json_extract(data,'$.contentHash')))
) STRICT;
CREATE TABLE tasks (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 plan_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.planVersionId')) STORED NOT NULL,
 plan_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.planId')) STORED NOT NULL,
 run_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.runId')) STORED NOT NULL,
 project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.projectId')) STORED NOT NULL,
 task_key TEXT GENERATED ALWAYS AS (json_extract(data,'$.spec.key')) STORED NOT NULL,
 status TEXT GENERATED ALWAYS AS (json_extract(data,'$.status')) STORED NOT NULL
 CHECK(status IN ('PENDING','READY','DISPATCHING','RUNNING','BLOCKED','PAUSED','REVIEW','COMPLETED','FAILED','CANCELLED')),
 acceptance_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.acceptanceId')) STORED REFERENCES task_acceptances(id),
 FOREIGN KEY(plan_version_id,plan_id) REFERENCES plan_versions(id,plan_id),
 FOREIGN KEY(plan_id,run_id,project_id) REFERENCES plans(id,run_id,project_id),
 UNIQUE(plan_version_id,task_key), UNIQUE(id,plan_version_id),
 CHECK(json_extract(data,'$.id') IS id), CHECK(json_extract(data,'$.rowVersion') > 0),
 CHECK(status <> 'COMPLETED' OR acceptance_id IS NOT NULL)
) STRICT;
CREATE TABLE milestones (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 plan_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.planVersionId')) STORED NOT NULL REFERENCES plan_versions(id),
 milestone_key TEXT GENERATED ALWAYS AS (json_extract(data,'$.spec.key')) STORED NOT NULL,
 UNIQUE(plan_version_id,milestone_key), CHECK(json_extract(data,'$.id') IS id),
 CHECK(json_extract(data,'$.status') IN ('PENDING','ACCEPTED')),
 CHECK(json_extract(data,'$.status') <> 'ACCEPTED' OR (json_extract(data,'$.snapshotDigest') IS NOT NULL AND json_extract(data,'$.reviewEvidenceId') IS NOT NULL))
) STRICT;
CREATE TABLE task_dependencies (
 plan_version_id TEXT NOT NULL REFERENCES plan_versions(id), predecessor_id TEXT NOT NULL, successor_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind='task_completed'),
 PRIMARY KEY(plan_version_id,predecessor_id,successor_id), CHECK(predecessor_id<>successor_id),
 FOREIGN KEY(predecessor_id,plan_version_id) REFERENCES tasks(id,plan_version_id),
 FOREIGN KEY(successor_id,plan_version_id) REFERENCES tasks(id,plan_version_id)
) STRICT;
CREATE TABLE events (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 event_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.id')) STORED NOT NULL UNIQUE,
 event_type TEXT GENERATED ALWAYS AS (json_extract(data,'$.eventType')) STORED NOT NULL,
 aggregate_type TEXT GENERATED ALWAYS AS (json_extract(data,'$.aggregateType')) STORED NOT NULL,
 aggregate_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.aggregateId')) STORED NOT NULL,
 aggregate_sequence INTEGER GENERATED ALWAYS AS (json_extract(data,'$.aggregateSequence')) STORED NOT NULL,
 payload TEXT GENERATED ALWAYS AS (json_extract(data,'$.payload')) STORED NOT NULL CHECK(json_valid(payload)),
 occurred_at TEXT GENERATED ALWAYS AS (json_extract(data,'$.occurredAt')) STORED NOT NULL,
 recorded_at TEXT GENERATED ALWAYS AS (json_extract(data,'$.recordedAt')) STORED NOT NULL,
 idempotency_key TEXT GENERATED ALWAYS AS (json_extract(data,'$.idempotencyKey')) STORED NOT NULL UNIQUE,
 schema_version INTEGER GENERATED ALWAYS AS (json_extract(data,'$.schemaVersion')) STORED NOT NULL CHECK(schema_version=1),
 project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 UNIQUE(aggregate_id,aggregate_sequence), CHECK(event_id IS id)
) STRICT;
CREATE TABLE task_state_transitions (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 task_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.taskId')) STORED NOT NULL REFERENCES tasks(id),
 task_row_version INTEGER GENERATED ALWAYS AS (json_extract(data,'$.taskRowVersion')) STORED NOT NULL,
 event_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.eventId')) STORED NOT NULL UNIQUE REFERENCES events(id),
 UNIQUE(task_id,task_row_version), CHECK(json_extract(data,'$.id') IS id)
) STRICT;
CREATE TABLE task_acceptances (
 id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)),
 task_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.taskId')) STORED NOT NULL REFERENCES tasks(id),
 CHECK(json_extract(data,'$.id') IS id)
) STRICT;
CREATE TABLE command_receipts (
 key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL CHECK(json_valid(result))
) STRICT;
CREATE INDEX tasks_ready ON tasks(plan_version_id,status);
CREATE INDEX tasks_run ON tasks(run_id);
CREATE INDEX deps_successor ON task_dependencies(plan_version_id,successor_id);
CREATE INDEX events_type_time ON events(event_type,recorded_at);
CREATE INDEX transitions_task ON task_state_transitions(task_id,task_row_version);
CREATE TRIGGER frozen_version_update BEFORE UPDATE ON plan_versions WHEN OLD.status='APPROVED'
 BEGIN SELECT RAISE(ABORT,'Approved version is immutable'); END;
CREATE TRIGGER frozen_version_delete BEFORE DELETE ON plan_versions
 BEGIN SELECT RAISE(ABORT,'Version history is immutable'); END;
CREATE TRIGGER frozen_dependency_insert BEFORE INSERT ON task_dependencies
 WHEN (SELECT status FROM plan_versions WHERE id=NEW.plan_version_id)='APPROVED'
 BEGIN SELECT RAISE(ABORT,'Approved graph is immutable'); END;
CREATE TRIGGER frozen_dependency_delete BEFORE DELETE ON task_dependencies
 WHEN (SELECT status FROM plan_versions WHERE id=OLD.plan_version_id)='APPROVED'
 BEGIN SELECT RAISE(ABORT,'Approved graph is immutable'); END;
CREATE TRIGGER dependency_no_update BEFORE UPDATE ON task_dependencies
 BEGIN SELECT RAISE(ABORT,'Replace draft graph through application'); END;
CREATE TRIGGER task_identity_immutable BEFORE UPDATE ON tasks
 WHEN NEW.plan_version_id<>OLD.plan_version_id OR NEW.plan_id<>OLD.plan_id OR
 json_extract(NEW.data,'$.spec') IS NOT json_extract(OLD.data,'$.spec') OR json_extract(NEW.data,'$.specHash') IS NOT json_extract(OLD.data,'$.specHash')
 BEGIN SELECT RAISE(ABORT,'Task definition is immutable'); END;
CREATE TRIGGER terminal_task_immutable BEFORE UPDATE ON tasks WHEN OLD.status IN ('COMPLETED','CANCELLED')
 BEGIN SELECT RAISE(ABORT,'Terminal task is immutable'); END;
CREATE TRIGGER task_status_history BEFORE UPDATE ON tasks WHEN NEW.status<>OLD.status
 BEGIN
 SELECT CASE WHEN OLD.status IN ('COMPLETED','CANCELLED') THEN RAISE(ABORT,'Terminal task is immutable') END;
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM task_state_transitions t JOIN events e ON e.id=t.event_id
 WHERE t.task_id=NEW.id AND t.task_row_version=json_extract(NEW.data,'$.rowVersion')
 AND json_extract(t.data,'$.from')=OLD.status AND json_extract(t.data,'$.to')=NEW.status
 AND json_extract(e.payload,'$.taskId')=NEW.id AND json_extract(e.payload,'$.to')=NEW.status)
 THEN RAISE(ABORT,'Task change requires history and event') END;
 SELECT CASE WHEN NEW.status='COMPLETED' AND NOT EXISTS (SELECT 1 FROM task_acceptances a WHERE a.id=NEW.acceptance_id
 AND a.task_id=NEW.id AND json_extract(a.data,'$.specHash')=json_extract(NEW.data,'$.specHash')
 AND json_extract(a.data,'$.snapshotDigest')=json_extract(NEW.data,'$.submission.snapshotDigest'))
 THEN RAISE(ABORT,'Task completion requires matching acceptance') END;
 END;
`;
