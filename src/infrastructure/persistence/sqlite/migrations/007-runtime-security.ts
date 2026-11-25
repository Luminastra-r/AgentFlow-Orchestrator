export const runtimeSecuritySql = `
CREATE TABLE runtime_security_records (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
 data TEXT NOT NULL CHECK(json_valid(data)), CHECK(json_extract(data,'$.id') IS id)
) STRICT;
CREATE INDEX runtime_security_history ON runtime_security_records(project_id,kind);
CREATE TRIGGER runtime_security_no_update BEFORE UPDATE ON runtime_security_records BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
CREATE TRIGGER runtime_security_no_delete BEFORE DELETE ON runtime_security_records BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
CREATE TABLE runtime_security_bindings (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
`;
