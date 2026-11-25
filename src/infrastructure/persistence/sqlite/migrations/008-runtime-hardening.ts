export const runtimeHardeningSql=`
CREATE TABLE runtime_execution_contexts (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE TABLE security_execution_permits (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
 operation_id TEXT NOT NULL UNIQUE REFERENCES external_operations(id),
 data TEXT NOT NULL CHECK(json_valid(data)), consumed_at TEXT
) STRICT;
CREATE TRIGGER security_permit_immutable BEFORE UPDATE OF id,project_id,operation_id,data ON security_execution_permits BEGIN SELECT RAISE(ABORT,'Immutable security permit'); END;
CREATE TRIGGER security_permit_once BEFORE UPDATE OF consumed_at ON security_execution_permits WHEN OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL BEGIN SELECT RAISE(ABORT,'Permit already consumed'); END;
CREATE TRIGGER security_permit_no_delete BEFORE DELETE ON security_execution_permits BEGIN SELECT RAISE(ABORT,'Append-only security permit'); END;
CREATE TABLE runtime_monitor_jobs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
 data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
`;
