import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { executionFixture } from './execution-helpers.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { ModelRegistry } from '../../src/application/model-registry.js';
import { RuntimeSecurity } from '../../src/application/security/runtime-security.js';
import { defaultRoleContractConfig,RolePermissionService } from '../../src/application/roles/role-service.js';
import { ContextSourceService } from '../../src/application/context/sources.js';
import { ContextAssembler } from '../../src/application/context/assembler.js';
import { HandoffService } from '../../src/application/context/handoff.js';
import type { RoleScope,ContextSourceConfig,RoleContractConfig } from '../../src/domain/role-context.js';

export function roleContextFixture(t:TestContext){
 const f=executionFixture(t,{model:true,files:30}),a=f.attempts.create(f.task.id,'builder','a');f.attempts.start(a.id,'fake','session','start');f.gate.submit(a.id,'claims all 30 files complete','claim');
 const registry=new AgentRegistry(new SqliteAgentStore(f.db),f.clock),permissions=new RolePermissionService(registry,new ModelRegistry([],[]),new RuntimeSecurity(f.db),f.budget),sources=new ContextSourceService(f.kernel,f.evidence),assembler=new ContextAssembler(sources,permissions),handoffs=new HandoffService(sources,assembler,permissions);
 const scope:RoleScope={project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:a.id,execution_generation:a.executionGeneration,workspace_alias:null};
 const base={context_type:'PROJECT' as const,project_id:f.project.id,plan_version_id:null,task_id:null,attempt_id:null,execution_generation:null,source_version:'1',sensitivity_level:'PROJECT' as const,expires_at:null};
 const approved=(type:'USER_REQUIREMENT'|'SECURITY_POLICY')=>sources.publishApproved({...base,source_type:type,source_reference:{table:'AUTHORED',id:type},authored_content:{text:type}},`source/${type}`);
 approved('USER_REQUIREMENT');approved('SECURITY_POLICY');
 const ref=(type:ContextSourceConfig['source_type'],table:ContextSourceConfig['source_reference']['table'],id:string)=>sources.register({...base,context_type:type==='PLAN_VERSION'?'PLAN':type==='EVIDENCE'?'EVIDENCE':'EXECUTION',project_id:scope.project_id,plan_version_id:scope.plan_version_id,task_id:scope.task_id,attempt_id:scope.attempt_id,execution_generation:scope.execution_generation,source_type:type,source_reference:{table,id},authored_content:null},`ref/${id}`);
 ref('PLAN_VERSION','plan_versions',f.version.id);ref('TASK','tasks',f.task.id);ref('ATTEMPT','task_attempts',a.id);const incident=ref('INCIDENT','incident_contexts',f.gate.incidents(a.id)[0]!.id);
 const e=f.evidence.recorder('SYSTEM_VERIFICATION','controlled-checker').record({attemptId:a.id,operationId:null,evidenceType:'TEST_REPORT',content:{actual_calls:0}},'trusted-evidence');f.evidence.verify(e.id);const evidence=ref('EVIDENCE','evidence_records',e.id);
 const review=f.evidence.recorder('SYSTEM_VERIFICATION','controlled-reviewer').record({attemptId:a.id,operationId:null,evidenceType:'REVIEW_REPORT',content:{verdict:'NEEDS_HUMAN',issues:['zero actual calls']}},'review-report');f.evidence.verify(review.id);const reviewRef=ref('EVIDENCE','evidence_records',review.id);
 const role=(type:RoleContractConfig['role_type'])=>registry.registerRoleContract(defaultRoleContractConfig(type,{project_id:f.project.id,role_id:{PROJECT_MANAGER:'pm',PLANNER:'planner',BUILDER:'builder',REVIEWER:'reviewer'}[type],permission_scope:{task_ids:[f.task.id],workspace_aliases:['one','two'],read_roots:[f.directory],write_roots:type==='BUILDER'?[f.directory]:[]},model_routing_policy:{policy:['PLANNER','REVIEWER'].includes(type)?'QUALITY_FIRST':'COST_FIRST',allowed_profile_ids:['not-called'],requires_escalation_reason:['PLANNER','REVIEWER'].includes(type)},context_policy:{required_types:[],optional_types:['INCIDENT','EVIDENCE','AGENT_SUMMARY','EXTERNAL_DOCUMENT','SOURCE_CODE'],max_tokens:50000,sensitivity_ceiling:'PROJECT'}}),`role/${type}`);
 const roles={PROJECT_MANAGER:role('PROJECT_MANAGER'),PLANNER:role('PLANNER'),BUILDER:role('BUILDER'),REVIEWER:role('REVIEWER')};
 const assemble=(type:keyof typeof roles,extra:Partial<Parameters<ContextAssembler['assemble']>[0]>={})=>assembler.assemble({role_contract_id:roles[type].id,scope,token_budget:50000,required_context_ids:[],optional_context_ids:[],...extra},randomUUID());
 return {...f,a,scope,sources,assembler,handoffs,roles,assemble,base,ref,e,evidenceRef:evidence,incident,permissions,review,reviewRef};
}

