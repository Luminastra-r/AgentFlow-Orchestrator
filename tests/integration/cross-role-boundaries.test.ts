import test from 'node:test';
import assert from 'node:assert/strict';
import { crossRoleModelFixture } from '../fixtures/cross-role-model-helpers.js';
import { RoleExecutionEvidenceService } from '../../src/index.js';

test('late PM Planner and Reviewer results remain v2 evidence and cannot complete approved v3',async t=>{
 const f=await crossRoleModelFixture(t),inputs=[f.input(0),f.input(1),f.input(2)];
 for(const input of inputs)await f.invocations.invoke(input,'execute');
 const isolated=f.evidence.recorder('SYSTEM_VERIFICATION','fake-isolation-checker').record({attemptId:f.scope.attempt_id,operationId:null,evidenceType:'AGENT_EXECUTION_LOG',content:{attemptId:f.scope.attempt_id,isolated:true,scope:'TEST_ONLY'}},'isolation');f.evidence.verify(isolated.id);f.attempts.isolate(f.scope.attempt_id,isolated.id,'stop-v2');
 const next=f.core.createVersion(f.plan.id,f.version.id,f.version.snapshot,'v3');f.core.approveVersion(next.id,1,next.contentHash,'owner','approve-v3');f.core.activateVersion(next.id,f.version.id,'activate-v3');f.core.refreshReadiness(next.id,'ready-v3');const target=f.core.tasks(next.id)[0]!;
 const collector=new RoleExecutionEvidenceService(f.kernel,f.evidence,f.gate,f.invocations);
 for(const input of inputs){const result=collector.evaluate({invocation_id:input.invocation_id,project_id:f.project.id,summary:'late success',evidence_ids:[]},f.clock.id());assert.equal(result.gate.status,'REJECTED');assert.equal(result.receipt.planVersionId,f.version.id);}
 assert.equal(f.core.getTask(target.id).status,'READY');assert.equal(f.core.getTask(target.id).acceptanceId,null);assert.equal(f.calls(),3);
});

test('ATOMIC deferral starts without a reused Permit only after current authority is checked',async t=>{
 const f=await crossRoleModelFixture(t),input={...f.input(0),deferrable:true,earliest_start_at:new Date(Date.parse(f.clock.now())+1000).toISOString()};
 const deferred=await f.invocations.invoke(input,'delay');assert.ok('deferred' in deferred);assert.equal(f.calls(),0);assert.equal(f.budget.balance(f.account.id).spent,0);assert.equal(f.db.prepare('SELECT count(*) n FROM security_execution_permits').get()?.n,0);
 f.clock.advance(1001);const result=await f.invocations.invoke(input,'due');assert.equal(result.operation?.status,'SUCCEEDED');assert.equal(f.calls(),1);const permit=f.db.prepare('SELECT consumed_at FROM security_execution_permits').get();assert.ok(permit?.consumed_at);
 await f.invocations.invoke(input,'replay');assert.equal(f.calls(),1);assert.equal(f.db.prepare('SELECT count(*) n FROM security_execution_permits').get()?.n,1);
});

test('UNKNOWN ATOMIC work cannot be relabelled as a future unsent invocation',async t=>{
 const f=await crossRoleModelFixture(t,'missing'),input=f.input(2);await f.invocations.invoke(input,'unknown');const op=f.invocations.get(input.invocation_id,f.project.id).operation!;assert.equal(op.status,'UNKNOWN');
 await assert.rejects(f.invocations.invoke({...input,deferrable:true,earliest_start_at:new Date(Date.parse(f.clock.now())+1000).toISOString()},'pretend-unsent'),/identity changed/);
 await f.invocations.resumePending();assert.equal(f.calls(),1);assert.equal(f.invocations.get(input.invocation_id,f.project.id).operation?.id,op.id);assert.ok(f.budget.balance(f.account.id).held>0);
});
