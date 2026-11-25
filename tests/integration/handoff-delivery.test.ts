import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { roleContextFixture } from '../fixtures/role-context-helpers.js';
import { HandoffDeliveryService } from '../../src/application/context/delivery.js';
import type { RoleInvocationService,RoleInvocationInput } from '../../src/application/roles/invocation.js';
import type { AgentHandoffInput } from '../../src/domain/role-context.js';
import { invocationAgentFixture } from '../fixtures/role-invocation-helpers.js';
import { defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtime } from '../../src/infrastructure/runtime.js';

function setup(t:Parameters<typeof roleContextFixture>[0]) {
  const f=roleContextFixture(t),p=f.assemble('BUILDER',{optional_context_ids:[f.incident.id]});
  const input:AgentHandoffInput={handoff_id:randomUUID(),project_id:f.project.id,source_role:'planner',target_role:'builder',source_role_contract_id:f.roles.PLANNER.id,target_role_contract_id:f.roles.BUILDER.id,task_id:f.task.id,attempt_id:f.a.id,plan_version_id:f.version.id,execution_generation:f.a.executionGeneration,context_package_id:p.id,escalation_reason:null,required_artifacts:[],expected_outputs:[...f.task.spec.expectedOutputs],acceptance_conditions:[...f.task.spec.requiredChecks],deadline:new Date(Date.parse(f.clock.now())+60000).toISOString(),budget_scope:{account_id:f.account.id,max_cost:0},permission_scope:['SUBMIT_TASK_RESULT'],handoff_status:'VALIDATED',idempotency_key:randomUUID()};
  const handoff=f.handoffs.register(input,'handoff'),calls:RoleInvocationInput[]=[];
  const port={invoke:async (i:RoleInvocationInput)=>{calls.push(i);return {invocation:i,operation:null};}} as unknown as RoleInvocationService;
  const delivery=new HandoffDeliveryService(f.handoffs,port);
  return {...f,handoff,calls,delivery};
}
test('handoff delivery fixes invocation identity independently of delivery key and preserves immutable scope',async t=>{
  const f=setup(t),options={estimated_cost:0,source_authorization_reference:f.version.id};
  await f.delivery.dispatch(f.handoff.id,f.project.id,options,'first');await f.delivery.dispatch(f.handoff.id,f.project.id,options,'second');
  assert.equal(f.calls.length,2);assert.equal(f.calls[0]!.invocation_id,f.calls[1]!.invocation_id);
  assert.equal(f.calls[0]!.handoff_id,f.handoff.id);assert.equal(f.calls[0]!.scope.attempt_id,f.a.id);
  assert.equal(f.calls[0]!.scope.execution_generation,f.a.executionGeneration);
  const events=f.kernel.store.atomic(tx=>tx.repositories.events.list().filter(e=>e.eventType==='handoff.delivery_observed'));
  assert.equal(events.length,2);assert.equal(events[0]!.planVersionId,f.version.id);
});
test('handoff delivery rejects inflated cost before invoking backend',async t=>{
  const f=setup(t);await assert.rejects(f.delivery.dispatch(f.handoff.id,f.project.id,{estimated_cost:1,source_authorization_reference:f.version.id},'cost'),/budget/i);
  assert.equal(f.calls.length,0);
});
test('handoff request revalidates context and does not send network work',t=>{
  const f=setup(t),event=f.delivery.request(f.handoff.id,f.project.id,{estimated_cost:0,source_authorization_reference:f.version.id},'request');
  assert.equal(event.eventType,'handoff.requested');assert.equal(f.calls.length,0);
  f.clock.advance(100000000);
  assert.throws(()=>f.delivery.request(f.handoff.id,f.project.id,{estimated_cost:0,source_authorization_reference:f.version.id},'stale'));
  assert.equal(f.calls.length,0);
});
test('handoff consumer only queues durable work and never invokes external backend in transaction',t=>{
  const f=setup(t),event=f.delivery.request(f.handoff.id,f.project.id,{estimated_cost:0,source_authorization_reference:f.version.id},'request');let queued=0;
  const c=f.delivery.consumer(source=>{queued++;return {...source,eventType:'handoff.ready'};});
  c.handle(event,{} as never);assert.equal(queued,1);assert.equal(f.calls.length,0);
});
test('handoff delivery cannot disclose another project contract',t=>{
  const f=setup(t);assert.throws(()=>f.delivery.request(f.handoff.id,randomUUID(),{estimated_cost:0,source_authorization_reference:f.version.id},'cross-project'),/another project/i);
});

async function actual(t:Parameters<typeof roleContextFixture>[0],mode='normal') {
  const handoffId=randomUUID(),hash=runtime.hash({kind:'handoff-invocation',handoffId});
  const invocationId=`${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`;
  const f=await invocationAgentFixture(t,true,mode,invocationId);
  const planner=f.registry.registerRoleContract(defaultRoleContractConfig('PLANNER',{project_id:f.project.id,role_id:'planner',permission_scope:{task_ids:[f.task.id],workspace_aliases:['one'],read_roots:[f.root],write_roots:[]},model_routing_policy:{policy:'FIXED_MODEL',allowed_profile_ids:['agent-fake'],requires_escalation_reason:true}}),'planner-role');
  const handoff=f.handoffs.register({handoff_id:handoffId,project_id:f.project.id,source_role:'planner',target_role:'builder',source_role_contract_id:planner.id,target_role_contract_id:f.role.id,task_id:f.task.id,attempt_id:f.a.id,plan_version_id:f.version.id,execution_generation:f.a.executionGeneration,context_package_id:f.pkg.id,escalation_reason:null,required_artifacts:[],expected_outputs:[...f.task.spec.expectedOutputs],acceptance_conditions:['execution-contract'],deadline:f.input.deadline,budget_scope:{account_id:f.account.id,max_cost:0},permission_scope:['SUBMIT_TASK_RESULT'],handoff_status:'VALIDATED',idempotency_key:randomUUID()},'actual-handoff');
  const delivery=new HandoffDeliveryService(f.handoffs,f.invocations,f.orchestrator);
  f.engine.registry.register(delivery.consumer((source,ctx)=>ctx.core.enqueueHandoffDelivery(source,ctx.key('ready'))));f.engine.register();
  const options={estimated_cost:0,source_authorization_reference:`plan_versions/${f.version.id}`};
  return {...f,handoff,delivery,options};
}
test('real EventEngine delivers approved handoff through Application service and actual ACP client once',async t=>{
  const f=await actual(t);
  for(let i=0;i<3;i++)f.delivery.request(f.handoff.id,f.project.id,f.options,`request-${i}`);
  let n=0;while(f.engine.tick('handoff-test')>0)assert.ok(++n<100);
  assert.equal(await f.delivery.pump(),3);
  const view=f.delivery.query(f.handoff.id,f.project.id);
  assert.equal(view.operation?.dispatchCount,1);assert.equal(view.completion_claim,true);
  assert.equal(view.request_sent,true);assert.equal(view.transport_acknowledged,true);
  assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions').length),1);
  assert.equal(f.kernel.store.atomic(tx=>tx.list('external_operations').filter(o=>o.operationType==='AGENT_DISPATCH').length),1);
  const wire=JSON.parse(readFileSync(join(f.root,'received-context.json'),'utf8'));
  assert.equal(wire.context_package_id,f.pkg.id);assert.equal(wire.context_hash,f.pkg.content_hash);
  assert.ok(wire.data_only.every((item:{instruction_authority:string})=>item.instruction_authority==='DATA_ONLY'));
  assert.equal(f.core.getTask(f.task.id).status==='COMPLETED',false);
  assert.equal(await f.delivery.pump(),0);
});
test('lost ACP result remains UNKNOWN and repeated delivery does not create a new session or operation',async t=>{
  const f=await actual(t,'disconnect');
  await f.delivery.dispatch(f.handoff.id,f.project.id,f.options,'one');
  await f.delivery.dispatch(f.handoff.id,f.project.id,f.options,'two');
  const before=f.delivery.query(f.handoff.id,f.project.id);
  assert.equal(before.operation?.status,'UNKNOWN');assert.equal(before.operation?.dispatchCount,1);
  await f.delivery.reconcile(f.handoff.id,f.project.id,'reconcile');
  const after=f.delivery.query(f.handoff.id,f.project.id);assert.ok(['UNKNOWN','MANUAL_REVIEW'].includes(after.operation!.status));
  assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions').length),1);
  assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_dispatches').length),1);
  assert.equal(after.completion_claim,false);
});
test('refused ready work cannot starve a subsequent authorized handoff delivery',async t=>{
  const f=await actual(t);
  f.delivery.request(f.handoff.id,f.project.id,{...f.options,estimated_cost:1},'refused-cost');
  f.delivery.request(f.handoff.id,f.project.id,f.options,'approved-cost');
  let n=0;while(f.engine.tick('refusal-test')>0)assert.ok(++n<100);
  assert.equal(await f.delivery.pump(),2);
  assert.equal(f.delivery.query(f.handoff.id,f.project.id).operation?.dispatchCount,1);
  assert.equal(f.kernel.store.atomic(tx=>tx.repositories.events.list().filter(e=>e.eventType==='handoff.delivery_refused').length),1);
  assert.equal(await f.delivery.pump(),0);
});
