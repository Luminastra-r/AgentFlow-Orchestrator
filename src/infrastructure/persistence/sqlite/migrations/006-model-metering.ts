const tables=['model_observations','budget_adjustments','model_usage_conflicts'];
export const meteringSql=tables.map(table=>`CREATE TABLE ${table}(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),operation_id TEXT GENERATED ALWAYS AS(json_extract(data,'$.operationId')) STORED NOT NULL REFERENCES external_operations(id)) STRICT;
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Append only metering audit'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Append only metering audit'); END;`).join('\n')+`
CREATE UNIQUE INDEX observation_node ON model_observations(operation_id,json_extract(data,'$.node'));
DROP TRIGGER operation_identity;
CREATE TRIGGER operation_identity BEFORE UPDATE ON external_operations WHEN
json_remove(NEW.data,'$.status','$.dispatchStartedAt','$.acknowledgedAt','$.completedAt','$.externalOperationId','$.reconciliationStatus','$.errorCode','$.errorMessage','$.dispatchCount','$.dispatchToken','$.dispatchLeaseExpiresAt','$.reservationId','$.rowVersion','$.updatedAt','$.firstTokenAt','$.usageReceivedAt','$.lastObservedAt') IS NOT
json_remove(OLD.data,'$.status','$.dispatchStartedAt','$.acknowledgedAt','$.completedAt','$.externalOperationId','$.reconciliationStatus','$.errorCode','$.errorMessage','$.dispatchCount','$.dispatchToken','$.dispatchLeaseExpiresAt','$.reservationId','$.rowVersion','$.updatedAt','$.firstTokenAt','$.usageReceivedAt','$.lastObservedAt')
BEGIN SELECT RAISE(ABORT,'Operation request identity is immutable'); END;
`;
