export const modelGatewaySql=`
CREATE TABLE model_calls (
 request_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE REFERENCES external_operations(id), data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE TRIGGER model_calls_identity BEFORE UPDATE ON model_calls
WHEN NEW.request_id!=OLD.request_id OR NEW.operation_id!=OLD.operation_id OR
 json_remove(NEW.data,'$.usage','$.provider_request_id','$.error_code')!=json_remove(OLD.data,'$.usage','$.provider_request_id','$.error_code')
BEGIN SELECT RAISE(ABORT,'Immutable model call attribution'); END;
CREATE TRIGGER model_calls_no_delete BEFORE DELETE ON model_calls BEGIN SELECT RAISE(ABORT,'Model call audit retained'); END;
`;
