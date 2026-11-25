import { z } from 'zod';
import { Id,Key,Text,Hash,Utc,Revision } from './models.js';
import { CapabilityName } from './agents/models.js';

const meta={id:Id,rowVersion:Revision,createdAt:Utc,updatedAt:Utc};
export const RoleType=z.enum(['PROJECT_MANAGER','PLANNER','BUILDER','REVIEWER']);
export const RoleAction=z.enum(['READ_PROJECT_CONTEXT','READ_SOURCE_CODE','MODIFY_SOURCE_CODE','EXECUTE_TESTS','SUBMIT_TASK_RESULT','PROPOSE_PLAN','APPROVE_PLAN','REQUEST_REPLAN','REQUEST_ESCALATION','REVIEW_MILESTONE','READ_BUDGET','MODIFY_BUDGET','MANAGE_AGENT_SESSION']);
export const EscalationReason=z.enum(['INITIAL_PLANNING','ARCHITECTURE_DECISION','MAJOR_REPLAN','COMPLEX_INCIDENT','MILESTONE_REVIEW','HUMAN_REQUEST']);
export const ContextType=z.enum(['PROJECT','PLAN','EXECUTION','EVIDENCE']);
export const ContextSourceType=z.enum(['USER_REQUIREMENT','APPROVED_ARCHITECTURE','PLAN_VERSION','TASK','ATTEMPT','OPERATION','EVIDENCE','INCIDENT','EVENT','BUDGET','SOURCE_CODE','AGENT_SUMMARY','EXTERNAL_DOCUMENT','SECURITY_POLICY']);
export const TrustLevel=z.enum(['USER_APPROVED','APPROVED','SYSTEM_OBSERVED','AGENT_REPORTED','UNTRUSTED']);
export const SensitivityLevel=z.enum(['PUBLIC','PROJECT','CONFIDENTIAL','SECRET']);
export const RoleScopeSchema=z.strictObject({project_id:Id,plan_version_id:Id,task_id:Id,attempt_id:Id.nullable(),execution_generation:z.number().int().nonnegative(),workspace_alias:Key.nullable()});
export type RoleScope=z.infer<typeof RoleScopeSchema>;
export const RoleContractConfigSchema=z.strictObject({
  project_id:Id,role_id:Key,role_type:RoleType,role_version:Revision,previous_version_id:Id.nullable(),description:Text,
  responsibilities:z.array(Text).min(1),allowed_actions:z.array(RoleAction),forbidden_actions:z.array(RoleAction),required_capabilities:z.array(CapabilityName),allowed_tools:z.array(Key),
  execution_backend:z.strictObject({kind:z.enum(['MODEL_GATEWAY','AGENT_ADAPTER']),agent_profile_id:Id.nullable()}),
  model_routing_policy:z.strictObject({policy:z.enum(['FIXED_MODEL','COST_FIRST','QUALITY_FIRST','BUDGET_CONSTRAINED']),allowed_profile_ids:z.array(Text).min(1),requires_escalation_reason:z.boolean()}),
  permission_scope:z.strictObject({task_ids:z.array(Id).min(1),workspace_aliases:z.array(Key),read_roots:z.array(Text),write_roots:z.array(Text)}),
  context_policy:z.strictObject({required_types:z.array(ContextSourceType),optional_types:z.array(ContextSourceType),max_tokens:z.number().int().positive().max(1000000),sensitivity_ceiling:SensitivityLevel}),
  budget_policy:z.strictObject({max_invocation_cost:z.number().int().nonnegative().safe().nullable()}),
  escalation_policy:z.strictObject({allowed_reasons:z.array(EscalationReason),max_requests:z.number().int().nonnegative()}),
  review_policy:z.strictObject({evidence_required:z.boolean(),may_change_task_status:z.literal(false)}),
});
export const RoleContractSchema=RoleContractConfigSchema.extend({...meta,content_hash:Hash});
export type RoleContractConfig=z.infer<typeof RoleContractConfigSchema>;
export type RoleContract=z.infer<typeof RoleContractSchema>;
export type RoleAction=z.infer<typeof RoleAction>;
export type ContextSourceType=z.infer<typeof ContextSourceType>;
export type ContextType=z.infer<typeof ContextType>;
export const SourceReferenceSchema=z.strictObject({table:z.enum(['projects','plan_versions','tasks','task_attempts','external_operations','evidence_records','incident_contexts','events','budget_accounts','AUTHORED']),id:Text});
export const ContextSourceConfigSchema=z.strictObject({
  context_type:ContextType,project_id:Id,plan_version_id:Id.nullable(),task_id:Id.nullable(),attempt_id:Id.nullable(),execution_generation:z.number().int().nonnegative().nullable(),
  source_type:ContextSourceType,source_reference:SourceReferenceSchema,source_version:Text,
  sensitivity_level:SensitivityLevel,expires_at:Utc.nullable(),authored_content:z.json().nullable(),
});
export const ContextSourceSchema=ContextSourceConfigSchema.extend({...meta,context_id:Id,content_hash:Hash,verification_status:z.enum(['VERIFIED','UNVERIFIED','REVOKED']),trust_level:TrustLevel,instruction_authority:z.literal('DATA_ONLY')}).refine(v=>v.id===v.context_id,'Context identity mismatch');
export type ContextSourceConfig=z.infer<typeof ContextSourceConfigSchema>;
export type ContextSourceReference=z.infer<typeof ContextSourceSchema>;
export const IncludedContextSchema=z.strictObject({context_id:Id,context_type:ContextType,source_type:ContextSourceType,source_reference:SourceReferenceSchema,content_hash:Hash,trust_level:TrustLevel,sensitivity_level:SensitivityLevel,instruction_authority:z.literal('DATA_ONLY'),content:z.json(),required:z.boolean()});
export const RoleContextPackageSchema=z.strictObject({...meta,package_id:Id,project_id:Id,role_id:Key,role_version:Revision,role_contract_id:Id,task_id:Id,attempt_id:Id.nullable(),plan_version_id:Id,execution_generation:z.number().int().nonnegative(),
  workspace_alias:Key.nullable(),
  instruction_reference:z.strictObject({role_contract_id:Id,content_hash:Hash}),included_context:z.array(IncludedContextSchema),omitted_context:z.array(z.strictObject({context_id:Id.nullable(),reason:Text,required:z.boolean()})),required_context_status:z.enum(['COMPLETE','CONTEXT_INCOMPLETE']),
  content_hash:Hash,estimated_tokens:z.number().int().nonnegative().safe(),estimate_status:z.literal('UTF8_BYTES_UPPER_BOUND'),context_budget:z.number().int().positive(),
  delta:z.strictObject({previous_package_id:Id.nullable(),added:z.array(Id),reused:z.array(Id),expired:z.array(Id),excluded:z.array(Id)}),expires_at:Utc,
}).refine(v=>v.id===v.package_id,'Package identity mismatch');
export type RoleContextPackage=z.infer<typeof RoleContextPackageSchema>;
export const HandoffConfigSchema=z.strictObject({handoff_id:Id,project_id:Id,source_role:Key,target_role:Key,source_role_contract_id:Id,target_role_contract_id:Id,task_id:Id,attempt_id:Id.nullable(),plan_version_id:Id,execution_generation:z.number().int().nonnegative(),context_package_id:Id,
  escalation_reason:EscalationReason.nullable(),
  required_artifacts:z.array(Id),expected_outputs:z.array(Text).min(1),acceptance_conditions:z.array(Text).min(1),deadline:Utc,
  budget_scope:z.strictObject({account_id:Id,max_cost:z.number().int().nonnegative().safe()}),permission_scope:z.array(RoleAction),handoff_status:z.literal('VALIDATED'),idempotency_key:Text,
});
export const AgentHandoffContractSchema=HandoffConfigSchema.extend({...meta,content_hash:Hash}).refine(v=>v.id===v.handoff_id,'Handoff identity mismatch');
export type AgentHandoffInput=z.infer<typeof HandoffConfigSchema>;
export type AgentHandoffContract=z.infer<typeof AgentHandoffContractSchema>;
