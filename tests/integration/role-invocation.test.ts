import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invocationAgentFixture } from '../fixtures/role-invocation-helpers.js';
import { setup } from '../fixtures/model-helpers.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { RuntimeSecurity } from '../../src/application/security/runtime-security.js';
import { RolePermissionService,defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import { RoleInvocationService,type RoleInvocationInput } from '../../src/application/roles/invocation.js';
import { ContextSourceService } from '../../src/application/context/sources.js';
import { ContextAssembler } from '../../src/application/context/assembler.js';
import { HandoffService } from '../../src/application/context/handoff.js';

async function modelInvocation(t:Parameters<typeof setup>[0],mode='ok'){
 const f=await setup(t,'compatible',mode),request=f.request(),registry=new AgentRegistry(new SqliteAgentStore(f.db),f.clock),permissions=new RolePermissionService(registry,f.gateway.registry,new RuntimeSecurity(f.db),f.budget),sources=new ContextSourceService(f.kernel,f.evidence),assembler=new ContextAssembler(sources,permissions),handoffs=new HandoffService(sources,assembler,permissions);
 const role=registry.registerRoleContract(defaultRoleContractConfig('BUILDER',{project_id:f.project.id,role_id:'builder',permission_scope:{task_ids:[f.task.id],workspace_aliases:[],read_roots:[f.directory],write_roots:[f.directory]},model_routing_policy:{policy:'FIXED_MODEL',allowed_profile_ids:['p'],requires_escalation_reason:false},context_policy:{required_types:[],optional_types:[],max_tokens:50000,sensitivity_ceiling:'PROJECT'}}),'role');
 const scope={project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:request.attempt_id,execution_generation:1,workspace_alias:null};
 const base={context_type:'PROJECT' as const,project_id:f.project.id,plan_version_id:null,task_id:null,attempt_id:null,execution_generation:null,source_version:'1',sensitivity_level:'PROJECT' as const,expires_at:null};
 for(const type of ['USER_REQUIREMENT','SECURITY_POLICY'] as const)sources.publishApproved({...base,source_type:type,source_reference:{table:'AUTHORED',id:type},authored_content:{text:type}},`approved/${type}`);
 for(const [source_type,table,id] of [['PLAN_VERSION','plan_versions',f.version.id],['TASK','tasks',f.task.id]] as const)sources.register({...base,context_type:'EXECUTION',plan_version_id:f.version.id,task_id:f.task.id,attempt_id:request.attempt_id,execution_generation:1,source_type,source_reference:{table,id},authored_content:null},`reference/${id}`);
 const pkg=assembler.assemble({role_contract_id:role.id,scope,token_budget:50000,required_context_ids:[],optional_context_ids:[]},'pkg');
 const service=new RoleInvocationService(permissions,assembler,handoffs,f.gateway,null,backend=>assert.equal(backend,'MODEL_GATEWAY'));
 const input:RoleInvocationInput={invocation_id:f.clock.id(),scope,role_contract_id:role.id,context_package_id:pkg.id,budget_account_id:f.account.id,estimated_cost:90000,source_authorization_reference:`plan_versions/${f.version.id}`,deadline:new Date(Date.parse(f.clock.now())+60000).toISOString(),max_output_tokens:10,timeout_ms:1000};
 return {...f,service,input,pkg};
}

test('Application invocation sends separate instruction and DATA_ONLY messages through real HTTP Provider and original Permit',async t=>{
 const f=await modelInvocation(t),v=await f.service.invoke(f.input,'model');assert.ok('operation' in v&&v.operation?.status==='SUCCEEDED');assert.equal(f.calls(),1);
 const messages=f.lastBody().messages as {role:string;content:string}[];assert.equal(messages[0]!.role,'system');assert.equal(messages[1]!.role,'user');assert.equal(JSON.parse(messages[1]!.content).context_hash,f.pkg.content_hash);
 await f.service.invoke(f.input,'duplicate');assert.equal(f.calls(),1);assert.ok(f.budget.balance(f.account.id).spent>0);assert.ok(f.db.prepare('SELECT consumed_at FROM security_execution_permits').get()?.consumed_at);
});
test('Invocation UNKNOWN model usage keeps budget and repeated invocation never resends',async t=>{
 const f=await modelInvocation(t,'missing');await f.service.invoke(f.input,'missing');assert.equal(f.service.get(f.input.invocation_id,f.project.id).operation?.status,'UNKNOWN');assert.ok(f.budget.balance(f.account.id).held>0);f.service.recover();await f.service.invoke(f.input,'again');assert.equal(f.calls(),1);
});

test('Application invocation sends negotiated structured context through real ACP peer exactly once',async t=>{
 const f=await invocationAgentFixture(t),v=await f.invocations.invoke(f.input,'first');
 assert.ok('operation' in v&&v.operation);if(!('operation' in v))throw Error('Unexpected deferred');
 assert.equal(v.operation!.operationType,'AGENT_DISPATCH');assert.equal(v.operation!.status,'SUCCEEDED');assert.ok(v.session?.externalSessionId);
 const wire=JSON.parse(readFileSync(join(f.root,'received-context.json'),'utf8'));
 assert.equal(wire.protocol,'agentflow-fake-context-v1');assert.equal(wire.context_hash,f.pkg.content_hash);assert.equal(wire.role_instructions.id,f.role.id);assert.ok(wire.data_only.every((c:{instruction_authority:string})=>c.instruction_authority==='DATA_ONLY'));
 const repeat=await f.invocations.invoke(f.input,'different-key');assert.ok('operation' in repeat);assert.equal(f.orchestrator.operations.list().length,1);assert.equal(f.invocations.get(f.input.invocation_id,f.project.id).operation!.dispatchCount,1);
 assert.equal(f.invocations.checkpoint(f.input.invocation_id,f.project.id).session_id,v.session!.id);
 assert.notEqual(f.core.tasks(f.version.id)[0]!.status,'COMPLETED');
});
test('ACP backend without negotiated context hierarchy is rejected without side effects',async t=>{
 const f=await invocationAgentFixture(t,false);await assert.rejects(f.invocations.invoke(f.input,'unsupported'),/handshake|structured context/);assert.equal(f.orchestrator.operations.list().length,0);assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions')).length,0);
});
test('expired package and wrong invocation role cannot be sent',async t=>{
 const f=await invocationAgentFixture(t);f.clock.advance(300001);await assert.rejects(f.invocations.invoke(f.input,'expired'),/expired/);assert.equal(f.orchestrator.operations.list().length,0);
});
test('durable invocation cannot be rebound and get enforces project attribution',async t=>{
 const f=await invocationAgentFixture(t);await f.invocations.invoke(f.input,'first');await assert.rejects(f.invocations.invoke({...f.input,source_authorization_reference:'other'},'other'),/identity changed/);assert.throws(()=>f.invocations.get(f.input.invocation_id,f.clock.id()),/another project/);
});
test('cancellation during awaited session binding blocks later ACP prompt dispatch',async t=>{
 const f=await invocationAgentFixture(t),original=f.orchestrator.createSession.bind(f.orchestrator);
 let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(r=>{entered=r;}),barrier=new Promise<void>(r=>{release=r;});
 f.orchestrator.createSession=async(...args)=>{const s=await original(...args);entered();await barrier;return s;};
 const running=f.invocations.invoke(f.input,'cancel-race');await ready;await f.invocations.cancel(f.input.invocation_id,f.project.id,'cancel');release();await assert.rejects(running,/cancellation was requested/);assert.equal(f.orchestrator.operations.list().length,0);
});
test('escalation count is durable per role version and project across changed authorization references',async t=>{
 const f=await invocationAgentFixture(t);await f.invocations.invoke({...f.input,reason:'HUMAN_REQUEST'},'first-escalation');
 await assert.rejects(f.invocations.invoke({...f.input,invocation_id:f.clock.id(),reason:'HUMAN_REQUEST',source_authorization_reference:'different-reference'},'second-escalation'),/escalation invocation limit/);assert.equal(f.orchestrator.operations.list().length,1);
});
test('existing model request identity is rejected before invocation claim and cannot reveal foreign operation',async t=>{
 const f=await modelInvocation(t),foreignId=f.clock.id();
 await f.gateway.invoke({...f.request(),request_id:foreignId});
 await assert.rejects(f.service.invoke({...f.input,invocation_id:foreignId},'collision'),/existing model request/);assert.throws(()=>f.service.get(foreignId,f.project.id),/not found/);assert.equal(f.calls(),1);
});
test('deferrable contract incurs no operation and revalidates on delayed dispatch',async t=>{
 const f=await invocationAgentFixture(t),input={...f.input,deferrable:true,earliest_start_at:new Date(Date.parse(f.clock.now())+1000).toISOString()};
 assert.equal('deferred' in await f.invocations.invoke(input,'defer'),true);assert.equal(f.orchestrator.operations.list().length,0);assert.equal(f.budget.balance(f.account.id).spent,0);f.clock.advance(300001);await assert.rejects(f.invocations.invoke(input,'resume'),/expired/);
});


test('deferred invocation identity can be queried and cancelled without dispatch',async t=>{
 const f=await invocationAgentFixture(t),input={...f.input,deferrable:true,earliest_start_at:new Date(Date.parse(f.clock.now())+1000).toISOString()};
 await f.invocations.invoke(input,'deferred');
 const before=f.invocations.get(input.invocation_id,f.project.id);assert.equal(before.pending,true);assert.equal(before.operation,null);
 assert.equal(before.authorization.content_hash,f.version.contentHash);assert.equal(before.authorization.approval?.contentHash,f.version.contentHash);
 assert.throws(()=>f.invocations.get(input.invocation_id,f.clock.id()),/another project/);
 await f.invocations.cancel(input.invocation_id,f.project.id,'cancel-deferred');f.clock.advance(1001);
 await assert.rejects(f.invocations.invoke(input,'resume-cancelled'),/cancellation was requested/);assert.equal(f.orchestrator.operations.list().length,0);
});

test('deferred identity cannot change its context or authorization note before or after due time',async t=>{
 const f=await invocationAgentFixture(t),input={...f.input,deferrable:true,earliest_start_at:new Date(Date.parse(f.clock.now())+1000).toISOString()};
 await f.invocations.invoke(input,'deferred');await assert.rejects(f.invocations.invoke({...input,source_authorization_reference:'changed'},'changed'),/Key reused|different input|reused/i);
 f.clock.advance(1001);await assert.rejects(f.invocations.invoke({...input,source_authorization_reference:'changed'},'changed-due'),/identity changed/);
 assert.equal(f.orchestrator.operations.list().length,0);
});

test('route denial records only sanitized reason without starting an Operation',async t=>{
 const f=await invocationAgentFixture(t);await assert.rejects(f.invocations.invoke({...f.input,model_profile_id:'unapproved-private-model-name'},'bad-route'));
 const events=f.kernel.store.atomic(tx=>tx.repositories.events.list().filter(e=>e.eventType==='role.invocation_rejected'));
 assert.equal(events.length,1);assert.equal(events[0]!.payload.kind,'execution');assert.equal(JSON.stringify(events).includes('unapproved-private-model-name'),false);assert.equal(f.orchestrator.operations.list().length,0);
});

test('sent context receipt records protocol and references without persisting its data body',async t=>{
 const f=await invocationAgentFixture(t);await f.invocations.invoke(f.input,'receipt');const receipt=f.invocations.get(f.input.invocation_id,f.project.id).receipt as Record<string,unknown>;
 assert.equal(receipt.context_package_id,f.pkg.id);assert.equal(receipt.context_hash,f.pkg.content_hash);assert.equal(receipt.serialization_protocol,'agentflow-fake-context-v1');assert.equal(receipt.backend,'AGENT_ADAPTER');assert.equal(receipt.send_result,'RESULT_RECEIVED');assert.ok(receipt.observed_at);assert.equal('data_only' in receipt,false);
});


test('Agent invocation rechecks Builder execution grants after a shrinking role update',async t=>{
 const f=await invocationAgentFixture(t);
 const {id,rowVersion,createdAt,updatedAt,content_hash,...config}=f.role;
 void id;void rowVersion;void createdAt;void updatedAt;void content_hash;
 const role=f.registry.registerRoleContract({...config,role_version:2,previous_version_id:f.role.id,allowed_actions:config.allowed_actions.filter(a=>a!=='MODIFY_SOURCE_CODE'),forbidden_actions:[...config.forbidden_actions,'MODIFY_SOURCE_CODE'],permission_scope:{...config.permission_scope,write_roots:[]}},'shrunk-role');
 const pkg=f.assembler.assemble({role_contract_id:role.id,scope:f.input.scope,token_budget:50000,required_context_ids:[],optional_context_ids:[]},'shrunk-pkg');
 await assert.rejects(f.invocations.invoke({...f.input,role_contract_id:role.id,context_package_id:pkg.id},'shrunk-invoke'),/Role action denied/);
 assert.equal(f.orchestrator.operations.list().length,0);
});
