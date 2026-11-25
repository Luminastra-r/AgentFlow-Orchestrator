export const agentSql = `
CREATE TABLE agent_profiles(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 agent_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.agentId')) STORED NOT NULL UNIQUE,
 CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 project_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.projectId')) STORED NOT NULL REFERENCES projects(id),
 profile_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.profileId')) STORED NOT NULL REFERENCES agent_profiles(id),
 creation_key TEXT GENERATED ALWAYS AS(json_extract(data,'$.creationKey')) STORED NOT NULL UNIQUE,
 external_session_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.externalSessionId')) STORED,
 UNIQUE(profile_id,external_session_id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE agent_dispatches(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 session_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.sessionId')) STORED NOT NULL REFERENCES agent_sessions(id),
 attempt_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.binding.attemptId')) STORED NOT NULL REFERENCES task_attempts(id),
 operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.binding.operationId')) STORED NOT NULL UNIQUE,
 dispatch_key TEXT GENERATED ALWAYS AS(json_extract(data,'$.binding.idempotencyKey')) STORED NOT NULL UNIQUE,
 FOREIGN KEY(operation_id,attempt_id) REFERENCES external_operations(id,attempt_id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE agent_cancellations(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 dispatch_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.dispatchId')) STORED NOT NULL REFERENCES agent_dispatches(id),
 operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.operationId')) STORED NOT NULL UNIQUE REFERENCES external_operations(id),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TABLE agent_event_receipts(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),
 dispatch_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.observation.dispatchId')) STORED NOT NULL REFERENCES agent_dispatches(id),
 connection_epoch INTEGER GENERATED ALWAYS AS(json_extract(data,'$.observation.connectionEpoch')) STORED NOT NULL,
 receive_sequence INTEGER GENERATED ALWAYS AS(json_extract(data,'$.observation.receiveSequence')) STORED NOT NULL,
 evidence_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.rawEvidenceId')) STORED NOT NULL REFERENCES evidence_records(id),
 event_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.domainEventId')) STORED NOT NULL UNIQUE REFERENCES events(id),
 UNIQUE(dispatch_id,connection_epoch,receive_sequence),CHECK(json_extract(data,'$.id') IS id)) STRICT;
CREATE TRIGGER agent_profile_frozen BEFORE UPDATE ON agent_profiles BEGIN SELECT RAISE(ABORT,'Agent profile is immutable'); END;
${['agent_profiles', 'agent_sessions', 'agent_dispatches', 'agent_cancellations', 'agent_event_receipts'].map(t => `CREATE TRIGGER ${t}_retain BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT,'Agent history retained'); END;`).join('\n')}
CREATE TRIGGER agent_session_epoch BEFORE UPDATE ON agent_sessions WHEN json_extract(NEW.data,'$.connectionEpoch')<json_extract(OLD.data,'$.connectionEpoch') BEGIN SELECT RAISE(ABORT,'Session epoch cannot regress'); END;
CREATE TRIGGER agent_dispatch_binding BEFORE UPDATE ON agent_dispatches WHEN
 json_remove(NEW.data,'$.transportStatus','$.externalTaskId','$.result','$.rowVersion','$.updatedAt') IS NOT json_remove(OLD.data,'$.transportStatus','$.externalTaskId','$.result','$.rowVersion','$.updatedAt')
 BEGIN SELECT RAISE(ABORT,'Dispatch binding is immutable'); END;
CREATE TRIGGER agent_receipt_identity BEFORE UPDATE ON agent_event_receipts WHEN
 json_remove(NEW.data,'$.processed','$.error','$.rowVersion','$.updatedAt') IS NOT json_remove(OLD.data,'$.processed','$.error','$.rowVersion','$.updatedAt')
 BEGIN SELECT RAISE(ABORT,'Agent event is immutable'); END;
`;
