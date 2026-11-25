import type { ModelUsage } from '../domain/model-gateway.js';
export interface ModelCallRecord {
  session_id?:string|null;request_id:string; operation_id:string; project_id:string; plan_version_id:string;task_id:string;attempt_id:string;role_id:string;
  provider_id:string;model_profile_id:string;model_id:string;pricing_snapshot_id:string;request_hash:string;
  provider_request_id:string|null;usage:ModelUsage|null;error_code:string|null;created_at:string;fallback:boolean;reduced_confidence:boolean;
}
export interface ModelJournal {
  databaseBinding?():unknown;insert(record:ModelCallRecord):void; finish(id:string,providerRequestId:string|null,usage:ModelUsage|null,error:string|null):void;list():ModelCallRecord[]}
