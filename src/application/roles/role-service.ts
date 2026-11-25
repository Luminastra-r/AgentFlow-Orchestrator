import { existsSync,realpathSync } from 'node:fs';
import { dirname,isAbsolute,relative,resolve } from 'node:path';
import { RoleContractConfigSchema,RoleScopeSchema,EscalationReason,type RoleContractConfig,type RoleContract,RoleAction,type RoleScope } from '../../domain/role-context.js';
import { ensure } from '../../domain/errors.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { ModelRegistry } from '../model-registry.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import { BudgetService } from '../execution/budget.js';
import type { RouteConstraints } from '../model-registry.js';
import { parseDshModelValue } from '../../domain/agents/live-execution.js';

/** Agent Profiles advertise the ACP opaque value (`["provider","model"]`) because
 * that is what the session must select; the Model Registry stores the plain model
 * id. Compare the decoded model, never the raw string. */
export function agentProfileModel(defaultModel: string | null): { provider: string | null; model: string | null } {
  if (!defaultModel) return { provider: null, model: null };
  const parsed = parseDshModelValue(defaultModel);
  return parsed ? { provider: parsed.provider, model: parsed.model } : { provider: null, model: defaultModel };
}

export const roleActionLimits:Record<RoleContractConfig['role_type'],readonly RoleAction[]>={
 PROJECT_MANAGER:['READ_PROJECT_CONTEXT','READ_BUDGET','REQUEST_REPLAN','REQUEST_ESCALATION'],
 PLANNER:['READ_PROJECT_CONTEXT','READ_SOURCE_CODE','READ_BUDGET','PROPOSE_PLAN','REQUEST_REPLAN','REQUEST_ESCALATION'],
 BUILDER:['READ_PROJECT_CONTEXT','READ_SOURCE_CODE','MODIFY_SOURCE_CODE','EXECUTE_TESTS','SUBMIT_TASK_RESULT','READ_BUDGET'],
 REVIEWER:['READ_PROJECT_CONTEXT','READ_SOURCE_CODE','READ_BUDGET','REVIEW_MILESTONE','REQUEST_ESCALATION'],
};
export function validateRoleEnvelope(config:RoleContractConfig){
 const allowed=roleActionLimits[config.role_type];ensure(config.allowed_actions.every(a=>allowed.includes(a)),'ROLE_PRIVILEGE_ESCALATION','Action exceeds the fixed role envelope');
 ensure(new Set(config.allowed_actions).size===config.allowed_actions.length&&!config.allowed_actions.some(a=>config.forbidden_actions.includes(a)),'ROLE_ACTION_CONFLICT','Ambiguous actions');
 ensure(config.execution_backend.kind==='AGENT_ADAPTER'?!!config.execution_backend.agent_profile_id:config.execution_backend.agent_profile_id===null,'ROLE_BACKEND','Backend and Agent Profile binding disagree');
 ensure((!['PLANNER','REVIEWER'].includes(config.role_type)&&config.model_routing_policy.policy!=='QUALITY_FIRST')||config.model_routing_policy.requires_escalation_reason,'ROLE_ESCALATION_REQUIRED','Planning and review model authorization require explicit reason');
 ensure(config.permission_scope.read_roots.every(isAbsolute)&&config.permission_scope.write_roots.every(isAbsolute),'ROLE_PATH','Explicit absolute permission roots required');
 ensure(config.role_type==='BUILDER'||config.permission_scope.write_roots.length===0,'ROLE_PRIVILEGE_ESCALATION','Only Builder may have write roots');
}
export function defaultRoleContractConfig(type:RoleContractConfig['role_type'],binding:Pick<RoleContractConfig,'project_id'|'role_id'|'permission_scope'|'model_routing_policy'> & Partial<Omit<RoleContractConfig,'project_id'|'role_id'|'permission_scope'|'model_routing_policy'|'role_type'>>):RoleContractConfig {
 const actions=[...roleActionLimits[type]];
 return RoleContractConfigSchema.parse({role_version:1,previous_version_id:null,description:type,responsibilities:[type],allowed_actions:actions,forbidden_actions:RoleAction.options.filter(action=>!actions.includes(action)),required_capabilities:[],allowed_tools:[],execution_backend:{kind:'MODEL_GATEWAY',agent_profile_id:null},context_policy:{required_types:['USER_REQUIREMENT','PLAN_VERSION','TASK','SECURITY_POLICY'],optional_types:[],max_tokens:32000,sensitivity_ceiling:'PROJECT'},budget_policy:{max_invocation_cost:null},escalation_policy:{allowed_reasons:EscalationReason.options,max_requests:1},review_policy:{evidence_required:true,may_change_task_status:false},...binding,role_type:type});
}
export interface RolePermissionInput {role_contract_id:string;action:RoleAction;scope:RoleScope;tool?:string;path?:string}
function inside(root:string,path:string){const canonical=(p:string):string=>{if(existsSync(p))return realpathSync(p);const parent=dirname(p);return parent===p?p:resolve(canonical(parent),relative(parent,p));};const r=canonical(resolve(root)),p=canonical(resolve(path)),rel=relative(r,p);return !rel.startsWith('..')&&!isAbsolute(rel);}
/** Pure authorization/preflight only. Actual execution still uses Gateway/Adapter and their existing gates. */
export class RolePermissionService {
 constructor(readonly registry:AgentRegistry,readonly modelRegistry:ModelRegistry,readonly security:RuntimeSecurity,readonly budget:BudgetService){}
 contract(id:string):RoleContract {const contract=this.registry.roleContract(id),versions=this.registry.roleContractVersions(contract.role_id,contract.project_id);ensure(versions.at(-1)?.id===id,'STALE_ROLE_CONTRACT','Role Contract version was superseded');return contract;}
 require(input:RolePermissionInput){
  const scope=RoleScopeSchema.parse(input.scope),role=this.contract(input.role_contract_id);validateRoleEnvelope(role);
  ensure(role.project_id===scope.project_id&&role.permission_scope.task_ids.includes(scope.task_id),'ROLE_SCOPE','Project/task outside role grant');
  ensure(role.allowed_actions.includes(input.action)&&!role.forbidden_actions.includes(input.action)&&roleActionLimits[role.role_type].includes(input.action),'ROLE_ACTION_DENIED','Role action denied');
  if(input.action==='EXECUTE_TESTS')ensure(input.tool&&role.allowed_tools.includes(input.tool),'ROLE_TOOL_DENIED','Test execution requires an explicit approved tool');
  if(input.tool)ensure(role.allowed_tools.includes(input.tool),'ROLE_TOOL_DENIED','Tool outside role grant');
  if(scope.workspace_alias)ensure(role.permission_scope.workspace_aliases.includes(scope.workspace_alias),'ROLE_WORKSPACE_DENIED','Workspace outside role grant');
  if(input.action==='MODIFY_SOURCE_CODE'||input.action==='READ_SOURCE_CODE')ensure(input.path&&isAbsolute(input.path)&& (input.action==='MODIFY_SOURCE_CODE'?role.permission_scope.write_roots:role.permission_scope.read_roots).some(root=>inside(root,input.path!)),'ROLE_PATH_DENIED','File outside role grant');
  this.registry.store.atomic(tx=>{
   tx.repositories.projects.get(scope.project_id);const task=tx.repositories.tasks.get(scope.task_id),plan=tx.repositories.plans.get(task.planId),version=tx.repositories.versions.get(scope.plan_version_id);
   ensure(task.projectId===scope.project_id&&task.planVersionId===scope.plan_version_id&&plan.projectId===scope.project_id&&plan.activeVersionId===scope.plan_version_id&&version.status==='APPROVED'&&version.planId===plan.id,'ROLE_PLAN_STALE','Current approved plan/task required');
   const head=tx.list('execution_heads').find(h=>h.taskId===task.id),run=tx.repositories.runs.get(task.runId),executing=['MODIFY_SOURCE_CODE','EXECUTE_TESTS','SUBMIT_TASK_RESULT','MANAGE_AGENT_SESSION'].includes(input.action);
   if(executing)ensure(head&&scope.attempt_id&&run.state==='ACTIVE','ROLE_EXECUTION_DENIED','Execution requires active run and Attempt');
   if(head){ensure(scope.attempt_id===head.attemptId&&scope.execution_generation===head.generation,'ROLE_GENERATION_STALE','Current execution head required');const attempt=tx.get('task_attempts',head.attemptId);ensure(attempt.projectId===scope.project_id&&attempt.taskId===scope.task_id&&attempt.planVersionId===scope.plan_version_id&&attempt.executionGeneration===scope.execution_generation,'ROLE_ATTEMPT_SCOPE','Attempt scope mismatch');
    if(['MODIFY_SOURCE_CODE','EXECUTE_TESTS','SUBMIT_TASK_RESULT','MANAGE_AGENT_SESSION'].includes(input.action))ensure(attempt.assignedRole===role.role_id&&attempt.runEpoch===run.epoch&&!['FAILED','INTERRUPTED','CANCELLED','UNKNOWN','SUCCEEDED'].includes(attempt.status),'ROLE_EXECUTION_DENIED','Execution requires own current Attempt');
   }else ensure(scope.attempt_id===null&&scope.execution_generation===0,'ROLE_GENERATION_STALE','No current Attempt exists');
  });
  if(role.execution_backend.kind==='AGENT_ADAPTER'){
   const profile=this.registry.profile(role.execution_backend.agent_profile_id!);ensure(profile.permissionScope.projectIds.includes(scope.project_id)&&(!scope.workspace_alias||profile.permissionScope.workspaceAliases.includes(scope.workspace_alias)),'ROLE_PROFILE_SCOPE','Agent Profile scope denied');
   const caps=this.registry.adapter(profile.adapterType).describeCapabilities();ensure(role.required_capabilities.every(name=>caps.some(c=>c.name===name&&c.support==='SUPPORTED')),'ROLE_CAPABILITY_UNAVAILABLE','Required backend capability not fully supported');
  }else ensure(role.required_capabilities.length===0,'ROLE_CAPABILITY_UNAVAILABLE','Agent capabilities require an Agent backend');
  this.security.assert(scope.project_id,'ROLE_AUTHORIZATION',role.role_id);return role;
 }
 check(input:RolePermissionInput){try{const role=this.require(input);return {allowed:true as const,role,reasons:[] as string[]};}catch(e){return {allowed:false as const,reasons:[e instanceof Error?e.message:'ROLE_DENIED']};}}
 authorizeModel(input:{role_contract_id:string;scope:RoleScope;reason?:RoleContractConfig['escalation_policy']['allowed_reasons'][number];requested_profile_id?:string;constraints?:RouteConstraints;budget_account_id:string;estimated_cost:number}){
  const role=this.require({role_contract_id:input.role_contract_id,scope:input.scope,action:'READ_PROJECT_CONTEXT'});
  ensure(Number.isSafeInteger(input.estimated_cost)&&input.estimated_cost>=0,'ROLE_COST','Explicit nonnegative estimate required');
  if(role.model_routing_policy.requires_escalation_reason)ensure(input.reason&&role.escalation_policy.allowed_reasons.includes(input.reason)&&role.escalation_policy.max_requests>0,'ROLE_ESCALATION_REQUIRED','Explicit approved escalation reason required');
  const route=this.modelRegistry.routes.find(r=>r.role_id===role.role_id&&r.project_id===role.project_id)??this.modelRegistry.routes.find(r=>r.role_id===role.role_id&&!r.project_id);
  ensure(route&&route.policy===role.model_routing_policy.policy,'ROLE_ROUTE_MISMATCH','Role route policy mismatch');
  const resolved=this.modelRegistry.resolve(role.role_id,role.project_id,input.requested_profile_id,{...input.constraints,allowed_profiles:role.model_routing_policy.allowed_profile_ids.filter(id=>!input.constraints?.allowed_profiles||input.constraints.allowed_profiles.includes(id))});
  if(role.execution_backend.kind==='AGENT_ADAPTER'){const profile=this.registry.profile(role.execution_backend.agent_profile_id!),advertised=agentProfileModel(profile.defaultModel);ensure(advertised.model===resolved.profile.provider_model_id&&(advertised.provider===null||advertised.provider===resolved.profile.provider_id),'ROLE_BACKEND_MODEL_MISMATCH','Agent Profile model differs from approved Model Registry route');}
  const primary=this.modelRegistry.profiles.find(p=>p.model_profile_id===route.model_profile_id);if(primary&&resolved.profile.quality_rank>primary.quality_rank)ensure(input.reason&&role.escalation_policy.allowed_reasons.includes(input.reason)&&role.escalation_policy.max_requests>0,'ROLE_ESCALATION_REQUIRED','Higher quality fallback requires approved escalation');
  this.registry.store.atomic(tx=>{const account=tx.get('budget_accounts',input.budget_account_id);ensure(account.projectId===role.project_id,'ROLE_BUDGET_SCOPE','Budget account project mismatch');ensure(account.scope==='PROJECT'&&account.scopeId===role.project_id||account.scope==='TASK'&&account.scopeId===input.scope.task_id||account.scope==='ATTEMPT'&&account.scopeId===input.scope.attempt_id||account.scope==='ROLE'&&account.scopeId===role.role_id||account.scope==='PLAN_VERSION'&&account.scopeId===input.scope.plan_version_id||account.scope==='MODEL'&&account.scopeId===resolved.profile.model_profile_id,'ROLE_BUDGET_SCOPE','Budget scope mismatch');const balance=this.budget.balanceIn(tx,account);ensure(!balance.blocked&&input.estimated_cost<=balance.available&&(role.budget_policy.max_invocation_cost===null||input.estimated_cost<=role.budget_policy.max_invocation_cost),'ROLE_BUDGET_DENIED','Existing budget does not permit estimate');});
  return {...resolved,authorization_only:true as const,invocation_started:false as const};
 }
 route(input:Parameters<RolePermissionService['authorizeModel']>[0]){return this.authorizeModel(input);}
}
