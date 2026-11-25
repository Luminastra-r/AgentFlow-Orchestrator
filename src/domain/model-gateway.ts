import { z } from 'zod';

export const ImagePartSchema=z.strictObject({type:z.literal('image'),url:z.string().max(6*1024*1024),mime_type:z.enum(['image/png','image/jpeg','image/webp','image/gif']).optional()});
export const TextPartSchema=z.strictObject({type:z.literal('text'),text:z.string()});
const count = z.number().int().nonnegative().safe();
export const ModelUsageSchema = z.object({
  input_tokens: count.nullable(), output_tokens: count.nullable(), total_tokens: count.nullable(),
  cached_input_tokens: count.nullable(), reasoning_tokens: count.nullable(),
  other_token_categories: z.record(z.string(), count), raw_usage: z.unknown(),
  usage_source: z.enum(['PROVIDER_RESPONSE','PROVIDER_USAGE_API','GATEWAY_ESTIMATE','AGENT_SELF_REPORT','UNAVAILABLE']),
  usage_status: z.enum(['REPORTED','ESTIMATED','PARTIAL','UNKNOWN','UNAVAILABLE']),
});
export type ModelUsage = z.infer<typeof ModelUsageSchema>;
export const ModelRequestSchema = z.strictObject({
  request_id: z.string().uuid(), project_id: z.string().uuid(), plan_version_id: z.string().uuid(),
  task_id: z.string().uuid(), attempt_id: z.string().uuid(), role_id: z.string().min(1),
  invocation_id:z.uuid().optional(),
  session_id:z.string().min(1).optional(),
  gateway_credential_id:z.string().min(1).optional(),
  model_profile_id: z.string().min(1).optional(),
  messages: z.array(z.strictObject({role:z.enum(['system','developer','user','assistant','tool']),content:z.union([z.string(),z.array(z.union([TextPartSchema,ImagePartSchema]))]).nullable(),
    tool_result_id:z.string().optional(),reasoning_context:z.string().optional(),
    tool_calls:z.array(z.strictObject({id:z.string(),name:z.string(),arguments:z.string()})).optional()})).min(1),
  tools:z.array(z.strictObject({name:z.string(),description:z.string().optional(),parameters:z.record(z.string(),z.json())})).optional(),
  top_p:z.number().min(0).max(1).optional(),stop_sequences:z.array(z.string()).max(16).optional(),
  tool_policy:z.enum(['auto','none','required']).optional(),
  response_format: z.enum(['text','json_object']).default('text'), max_output_tokens: count.positive(),
  estimated_input_tokens: count.positive(), temperature: z.number().min(0).max(2).optional(),
  timeout: count.positive().max(3500000), idempotency_key: z.string().min(1).optional(),
});
export type ModelRequest = z.infer<typeof ModelRequestSchema>;
export type Protocol = 'responses' | 'chat-completions';
export interface ModelCapabilities { streaming: boolean; streaming_usage: boolean; json_object: boolean; reasoning: boolean; images?:boolean | undefined }
export interface ModelProfile {
  model_profile_id: string; provider_id: string; display_name: string; model_alias: string;
  provider_model_id: string; api_protocol: Protocol; capabilities: ModelCapabilities;
  pricing_profile_id: string; enabled: boolean; quality_rank: number;
  timeout_policy: {max_ms:number}; retry_policy: {max_attempts:number};
}
export interface RoleRoute {
  role_id: string; project_id?: string | undefined; model_profile_id: string;
  policy: 'QUALITY_FIRST'|'COST_FIRST'|'FIXED_MODEL'|'BUDGET_CONSTRAINED';
  fallback: {allowed:boolean; profiles:string[]; requires_confirmation:boolean; reduced_confidence:boolean};
}
export interface ModelResponse {
  request_id:string; provider_request_id:string|null; provider_id:string; model_id:string;
  response_content:string; finish_reason:string; usage:ModelUsage; response_timestamp:string;
  raw_response_evidence:string|null;
  response_tool_calls?:{id:string;name:string;arguments:string}[];
  response_reasoning_context?:string;
}
export type ModelEvent = {type:'text';text:string}|{type:'usage';usage:ModelUsage}|{type:'complete';response:ModelResponse}|{type:'error';code:string}|{type:'wire';bytes:Uint8Array};
export class ModelProviderError extends Error {
  constructor(readonly code:string, readonly sent:boolean, readonly status:number|null=null) { super(code); }
}

