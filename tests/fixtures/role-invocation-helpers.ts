import type { TestContext } from 'node:test';
import { agentFixture } from './agent-helpers.js';
import { ModelRegistry } from '../../src/application/model-registry.js';
import { ModelGateway } from '../../src/application/model-gateway.js';
import { SqliteModelJournal } from '../../src/infrastructure/persistence/sqlite/model-journal.js';
import { RuntimeSecurity } from '../../src/application/security/runtime-security.js';
import { RolePermissionService,defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import { RoleInvocationService,type RoleInvocationInput } from '../../src/application/roles/invocation.js';
import { ContextSourceService } from '../../src/application/context/sources.js';
import { ContextAssembler } from '../../src/application/context/assembler.js';
import { HandoffService } from '../../src/application/context/handoff.js';
import type { RoleScope } from '../../src/domain/role-context.js';

export async function invocationAgentFixture(t:TestContext,roleContext=true,mode='normal',requestedInvocationId?:string){
 const f=await agentFixture(t,{roleContext,mode});
 const models=new ModelRegistry([{model_profile_id:'agent-fake',provider_id:'unused',display_name:'Fake ACP model declaration',model_alias:'fake',provider_model_id:'fake/model',api_protocol:'chat-completions',capabilities:{streaming:false,streaming_usage:false,json_object:false,reasoning:false},pricing_profile_id:'unused',enabled:true,quality_rank:0,timeout_policy:{max_ms:2000},retry_policy:{max_attempts:1}}],[{role_id:'builder',model_profile_id:'agent-fake',policy:'FIXED_MODEL',fallback:{allowed:false,profiles:[],requires_confirmation:false,reduced_confidence:false}}]);
 const permissions=new RolePermissionService(f.registry,models,new RuntimeSecurity(f.db),f.budget),sources=new ContextSourceService(f.kernel,f.evidence),assembler=new ContextAssembler(sources,permissions),handoffs=new HandoffService(sources,assembler,permissions);
 const role=f.registry.registerRoleContract(defaultRoleContractConfig('BUILDER',{project_id:f.project.id,role_id:'builder',execution_backend:{kind:'AGENT_ADAPTER',agent_profile_id:f.profile.id},permission_scope:{task_ids:[f.task.id],workspace_aliases:['one'],read_roots:[f.root],write_roots:[f.root]},model_routing_policy:{policy:'FIXED_MODEL',allowed_profile_ids:['agent-fake'],requires_escalation_reason:false},context_policy:{required_types:[],optional_types:['INCIDENT','EVIDENCE'],max_tokens:50000,sensitivity_ceiling:'PROJECT'}}),'invocation-role');
 const invocationId=requestedInvocationId??f.clock.id();
 const a=f.attempts.create(f.task.id,'builder','invocation-attempt');
 if(roleContext){const session=await f.orchestrator.createSession(f.project.id,f.profile.id,'one',`role-invocation/${invocationId}/session`);f.attempts.start(a.id,f.profile.adapterType,session.externalSessionId!,`role-invocation/${invocationId}/dispatch/start`);}
 const scope:RoleScope={project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:a.id,execution_generation:a.executionGeneration,workspace_alias:'one'};
 const base={context_type:'PROJECT' as const,project_id:f.project.id,plan_version_id:null,task_id:null,attempt_id:null,execution_generation:null,source_version:'1',sensitivity_level:'PROJECT' as const,expires_at:null};
 for(const type of ['USER_REQUIREMENT','SECURITY_POLICY'] as const)sources.publishApproved({...base,source_type:type,source_reference:{table:'AUTHORED',id:type},authored_content:{text:type}},`approved/${type}`);
 for(const [source_type,table,id] of [['PLAN_VERSION','plan_versions',f.version.id],['TASK','tasks',f.task.id]] as const)sources.register({...base,context_type:'EXECUTION',plan_version_id:f.version.id,task_id:f.task.id,attempt_id:a.id,execution_generation:a.executionGeneration,source_type,source_reference:{table,id},authored_content:null},`reference/${id}`);
 const pkg=assembler.assemble({role_contract_id:role.id,scope,token_budget:50000,required_context_ids:[],optional_context_ids:[]},'invocation-package');
 const gateway=new ModelGateway(f.kernel,f.evidence,f.budget,models,[],new SqliteModelJournal(f.db));
 const invocations=new RoleInvocationService(permissions,assembler,handoffs,gateway,f.orchestrator,backend=>{if(backend!=='AGENT_ADAPTER')throw Error('Test fixture only verifies Fake ACP');if(f.dsh.structuredContextProtocol!=='agentflow-fake-context-v1')throw Error('No Fake context handshake');});
 const input:RoleInvocationInput={invocation_id:invocationId,scope,role_contract_id:role.id,context_package_id:pkg.id,budget_account_id:f.account.id,estimated_cost:0,source_authorization_reference:`plan_versions/${f.version.id}`,deadline:new Date(Date.parse(f.clock.now())+60000).toISOString()};
 return {...f,a,models,permissions,sources,assembler,handoffs,role,pkg,gateway,invocations,input};
}
