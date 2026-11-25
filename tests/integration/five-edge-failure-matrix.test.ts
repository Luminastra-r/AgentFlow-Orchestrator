import test from 'node:test';
import assert from 'node:assert/strict';
import {fiveEdgeFixture} from '../fixtures/five-edge-matrix.js';
import type {HandoffDeliveryOptions} from '../../src/application/context/delivery.js';

const edges=[['pm','planner'],['planner','builder'],['builder','reviewer'],['reviewer','pm'],['pm','builder']] as const;
const modes=['before-submit','success','ack-lost','duplicate','cancel-prepared','timeout','plan-change'] as const;
for(const [source,target] of edges)for(const mode of modes)test(`five-edge ${source}->${target} ${mode} preserves real invocation and effect ownership`,async t=>{
 const f=await fiveEdgeFixture(t);
 // A real gate rejection supplies the original incident required by coordination edges.
 f.gate.submit(f.a.id,'No evidence can establish task completion','matrix-incident');
 const seed:string[]=[];
 if(source==='reviewer'){
  const warmId=f.delivery.invocationId(f.builderHandoff),warmPkg=f.assemble('builder');
  await f.invocations.invoke({invocation_id:warmId,dispatch_protocol:'ATOMIC_V1',scope:f.scope,role_contract_id:f.roles.builder!.id,context_package_id:warmPkg.id,budget_account_id:f.account.id,estimated_cost:0,source_authorization_reference:f.version.id,deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),max_output_tokens:100,timeout_ms:2000},'warm-builder');f.collect();
  const warmOp=f.invocations.get(warmId,f.project.id).operation!.id;seed.push(...f.kernel.store.atomic(tx=>tx.list('evidence_records').filter(e=>e.operationId===warmOp&&e.evidenceType==='FILE_ARTIFACT').map(e=>e.id)));
 }
 const sourceId=source==='builder'?f.delivery.invocationId(f.builderHandoff):f.clock.id(),sourcePkg=f.assemble(source,seed);
 await f.invocations.invoke({invocation_id:sourceId,dispatch_protocol:'ATOMIC_V1',scope:f.scope,role_contract_id:f.roles[source]!.id,context_package_id:sourcePkg.id,budget_account_id:f.account.id,estimated_cost:source==='builder'?0:500000,source_authorization_reference:f.version.id,deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),reason:'HUMAN_REQUEST',max_output_tokens:100,timeout_ms:2000},'matrix-source');
 const sourceView=f.invocations.get(sourceId,f.project.id);assert.equal(sourceView.operation?.status,'SUCCEEDED');
 const artifacts:string[]=[];
 if(source==='builder'){f.collect();const records=f.kernel.store.atomic(tx=>tx.list('evidence_records'));const artifact=records.find(e=>e.operationId===sourceView.operation!.id&&e.evidenceType==='FILE_ARTIFACT');assert.ok(artifact);artifacts.push(artifact.id);}
 if(source==='reviewer'){
  const response=(sourceView.receipt as {model_response_evidence_id:string}).model_response_evidence_id;
  const observed=f.evidence.inspect(f.kernel.store.atomic(tx=>tx.get('evidence_records',response)));assert.equal(observed.valid,true);
  const report=f.evidence.recorder('PROVIDER_CONFIRMATION','matrix-review-observer').record({attemptId:f.a.id,operationId:sourceView.operation!.id,evidenceType:'REVIEW_REPORT',content:{provider_response_evidence_id:response,observed_response:observed.content,authority:'REVIEW_INPUT_ONLY'}},'matrix-report');f.evidence.verify(report.id);artifacts.push(report.id);
 }
 const hid=f.clock.id(),iid=f.delivery.invocationId(hid);
 if(target==='builder')await f.agents.createSession(f.project.id,f.profile.id,'closure',`role-invocation/${iid}/session`);
 const pkg=f.assemble(target,artifacts);
 const h=f.handoffs.register({handoff_id:hid,project_id:f.project.id,source_role:source,target_role:target,source_role_contract_id:f.roles[source]!.id,target_role_contract_id:f.roles[target]!.id,task_id:f.task.id,attempt_id:f.a.id,plan_version_id:f.version.id,execution_generation:f.a.executionGeneration,context_package_id:pkg.id,escalation_reason:source==='pm'&&target==='planner'?'COMPLEX_INCIDENT':null,required_artifacts:artifacts,expected_outputs:[...f.task.spec.expectedOutputs],acceptance_conditions:[...f.task.spec.requiredChecks],deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),budget_scope:{account_id:f.account.id,max_cost:target==='builder'?0:500000},permission_scope:[target==='builder'?'SUBMIT_TASK_RESULT':target==='reviewer'?'REVIEW_MILESTONE':'READ_PROJECT_CONTEXT'],handoff_status:'VALIDATED',idempotency_key:hid},'matrix-handoff');
 const options:HandoffDeliveryOptions={source_invocation_id:sourceId,dispatch_protocol:'ATOMIC_V1',estimated_cost:target==='builder'?0:500000,source_authorization_reference:f.version.id,reason:'HUMAN_REQUEST',max_output_tokens:100,timeout_ms:mode==='timeout'?1:2000};
 const before=f.kernel.store.atomic(tx=>tx.list('external_operations').length);
 if(mode==='plan-change'){
  const sessions=f.agents.store.atomic(tx=>tx.agentList('agent_sessions'));for(const s of sessions)if(s.status!=='CLOSED')assert.equal((await f.agents.closeSession(s.id,s.projectId)).status,'CLOSED');
  const proof=f.evidence.recorder('RUNTIME_OBSERVATION','confirmed-fake-session-close').record({attemptId:f.a.id,operationId:null,evidenceType:'AGENT_EXECUTION_LOG',content:{attemptId:f.a.id,isolated:true,basis:'All independent Fake peer sessions returned successful close'}},'matrix-isolation');f.evidence.verify(proof.id);f.attempts.isolate(f.a.id,proof.id,'matrix-isolate');
  const next=f.core.createVersion(f.plan.id,f.version.id,f.version.snapshot,'matrix-v3');f.core.approveVersion(next.id,1,next.contentHash,'owner','matrix-approve');f.core.activateVersion(next.id,f.version.id,'matrix-active');
  await assert.rejects(f.delivery.dispatch(h.id,f.project.id,options,'stale'));assert.equal(f.kernel.store.atomic(tx=>tx.list('external_operations').length),before);assert.equal(f.core.tasks(next.id).some(task=>task.status==='COMPLETED'),false);return;
 }
 const agentSend=f.agents.sendPrepared.bind(f.agents),modelSend=f.gateway.sendPrepared.bind(f.gateway);
 if(mode==='before-submit'||mode==='cancel-prepared'){
  if(target==='builder')f.agents.sendPrepared=async()=>{throw Error('Injected failure before dispatch begin');};else f.gateway.sendPrepared=async()=>{throw Error('Injected failure before dispatch begin');};
 }
 const adapter=f.registry.adapter(f.profile.adapterType),submit=adapter.submitTask.bind(adapter),provider=f.gateway.providers[0]!,invoke=provider.invoke.bind(provider);
 if(mode==='ack-lost'){
  if(target==='builder')adapter.submitTask=async(...args)=>{await submit(...args);throw Error('Lost actual ACP response');};
  else provider.invoke=async(...args)=>{await invoke(...args);throw Error('Lost actual HTTP response');};
 }
 if(mode==='timeout'&&target==='builder')adapter.submitTask=async input=>submit({...input,timeoutMs:1});
 try{await f.delivery.dispatch(h.id,f.project.id,options,'matrix-send');}catch{assert.notEqual(mode,'success');assert.notEqual(mode,'duplicate');}
 f.agents.sendPrepared=agentSend;f.gateway.sendPrepared=modelSend;adapter.submitTask=submit;provider.invoke=invoke;
 const view=f.invocations.get(iid,f.project.id);assert.ok(view.operation);assert.equal(view.operation.attemptId,f.a.id);assert.equal(view.operation.executionRoleId,target);assert.equal(f.attempts.get(f.a.id).assignedRole,'builder');
 if(mode==='before-submit'||mode==='cancel-prepared'){
  assert.equal(view.operation.status,'PREPARED');assert.equal(view.operation.dispatchCount,0);
  if(target==='builder'){
   await assert.rejects(f.agents.sendPrepared(view.dispatch!.id,'not-authorized','missing-guard'),/send authority required/);
   await assert.rejects(f.agents.sendPrepared(view.dispatch!.id,'not-authorized','forged-guard',()=>{}),/send authority required/);
  }else{
   const request={request_id:iid,invocation_id:iid,project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:f.a.id,role_id:target,messages:[{role:'user' as const,content:'not-authorized'}],response_format:'text' as const,max_output_tokens:100,estimated_input_tokens:100,timeout:2000};
   await assert.rejects(f.gateway.sendPrepared(request,view.operation.id),/send authority required/);
   await assert.rejects(f.gateway.sendPrepared(request,view.operation.id,{credential_guard:()=>{}}),/send authority required/);
  }
  assert.equal(f.invocations.get(iid,f.project.id).operation!.dispatchCount,0);
  if(mode==='cancel-prepared'){await f.delivery.cancel(h.id,f.project.id,'cancel');assert.equal(f.invocations.get(iid,f.project.id).operation!.status,'CANCELLED');}
  else{await f.invocations.resumePending();if(f.invocations.get(iid,f.project.id).operation!.status==='PREPARED')await f.invocations.continuePrepared(iid,f.project.id);assert.equal(f.invocations.get(iid,f.project.id).operation!.status,'SUCCEEDED');}
 }else if(mode==='ack-lost'||mode==='timeout'){
  assert.equal(view.operation.status,'UNKNOWN');assert.equal(view.operation.dispatchCount,1);
  await f.delivery.dispatch(h.id,f.project.id,options,'uncertain-duplicate');assert.equal(f.invocations.get(iid,f.project.id).operation!.dispatchCount,1);
  if(target!=='builder')assert.ok(f.budget.balance(f.account.id).held>0);
 }else{
  assert.equal(view.operation.status,'SUCCEEDED');assert.equal(view.operation.dispatchCount,1);
  const calls=f.calls();await f.delivery.dispatch(h.id,f.project.id,options,'duplicate');assert.equal(f.calls(),calls);assert.equal(f.invocations.get(iid,f.project.id).operation!.dispatchCount,1);
 }
 assert.equal(f.kernel.store.atomic(tx=>tx.list('external_operations').length),before+1);assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
});
