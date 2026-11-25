/** Versioned contracts and reference manifests only; original execution records remain the fact source. */
export const roleContextSql=`
CREATE TABLE role_contract_versions (
  id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data) AND id=json_extract(data,'$.id')),
  project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.project_id')) STORED NOT NULL REFERENCES projects(id),
  role_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.role_id')) STORED NOT NULL,
  role_version INTEGER GENERATED ALWAYS AS (json_extract(data,'$.role_version')) STORED NOT NULL CHECK(role_version>0),
  previous_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.previous_version_id')) STORED REFERENCES role_contract_versions(id),
  UNIQUE(project_id,role_id,role_version)
) STRICT;
CREATE TABLE context_source_references (
  id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data) AND id=json_extract(data,'$.context_id')),
  project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.project_id')) STORED NOT NULL REFERENCES projects(id),
  plan_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.plan_version_id')) STORED REFERENCES plan_versions(id),
  task_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.task_id')) STORED REFERENCES tasks(id),
  attempt_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.attempt_id')) STORED REFERENCES task_attempts(id)
) STRICT;
CREATE INDEX context_sources_scope ON context_source_references(project_id,plan_version_id,task_id,attempt_id);
CREATE TABLE context_package_records (
  id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data) AND id=json_extract(data,'$.package_id')),
  project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.project_id')) STORED NOT NULL REFERENCES projects(id),
  role_contract_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.role_contract_id')) STORED NOT NULL REFERENCES role_contract_versions(id),
  plan_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.plan_version_id')) STORED NOT NULL REFERENCES plan_versions(id),
  task_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.task_id')) STORED NOT NULL REFERENCES tasks(id),
  attempt_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.attempt_id')) STORED REFERENCES task_attempts(id)
) STRICT;
CREATE INDEX context_packages_scope ON context_package_records(project_id,task_id,plan_version_id,role_contract_id);
CREATE TABLE handoff_contracts (
  id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data) AND id=json_extract(data,'$.handoff_id')),
  project_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.project_id')) STORED NOT NULL REFERENCES projects(id),
  source_role_contract_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.source_role_contract_id')) STORED NOT NULL REFERENCES role_contract_versions(id),
  target_role_contract_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.target_role_contract_id')) STORED NOT NULL REFERENCES role_contract_versions(id),
  context_package_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.context_package_id')) STORED NOT NULL REFERENCES context_package_records(id),
  plan_version_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.plan_version_id')) STORED NOT NULL REFERENCES plan_versions(id),
  task_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.task_id')) STORED NOT NULL REFERENCES tasks(id),
  attempt_id TEXT GENERATED ALWAYS AS (json_extract(data,'$.attempt_id')) STORED REFERENCES task_attempts(id),
  idempotency_key TEXT GENERATED ALWAYS AS (json_extract(data,'$.idempotency_key')) STORED NOT NULL,
  UNIQUE(project_id,idempotency_key)
) STRICT;
${['role_contract_versions','context_source_references','context_package_records','handoff_contracts'].map(table=>`
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only role/context contract'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only role/context contract'); END;`).join('\n')}
`;
