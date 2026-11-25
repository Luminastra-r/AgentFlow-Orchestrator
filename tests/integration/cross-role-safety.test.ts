import test from 'node:test';
import assert from 'node:assert/strict';
import { secureRuntime } from '../fixtures/runtime-hardening-helpers.js';
import { crossRoleModelFixture } from '../fixtures/cross-role-model-helpers.js';

test('cross-role operation refuses missing grant and cannot reuse a grant for another request identity',async t=>{
 const f=await crossRoleModelFixture(t),input=f.input(2);
 await assert.rejects(f.gateway.invoke({...f.request(),role_id:'reviewer',invocation_id:f.clock.id()}));assert.equal(f.calls(),0);
 await f.invocations.invoke(input,'valid');assert.equal(f.calls(),1);
 await assert.rejects(f.gateway.invoke({...f.request(),role_id:'reviewer',invocation_id:input.invocation_id}));assert.equal(f.calls(),1);
 assert.equal(f.gateway.journal.list().length,1);
 await assert.rejects(async()=>f.gateway.operations.prepare({attemptId:f.scope.attempt_id,operationType:'MODEL_INVOCATION',provider:'provider',modelId:'api-model',idempotencyKey:'forged-second-operation',payload:{fake:'payload'},paid:true,pricingSnapshotId:f.price.id,invocationId:input.invocation_id},'forged-second-operation'));
 assert.equal(f.gateway.operations.list().length,1);
});

test('role version change and Context expiration revoke new cross-role execution before transport',async t=>{
 const f=await crossRoleModelFixture(t),input=f.input(2),old=f.roles[2]!;
 const {id,rowVersion,createdAt,updatedAt,content_hash,...config}=old;void id;void rowVersion;void createdAt;void updatedAt;void content_hash;
 f.registry.registerRoleContract({...config,role_version:2,previous_version_id:old.id},'new-review-role');
 await assert.rejects(f.invocations.invoke(input,'superseded'),/superseded/);assert.equal(f.calls(),0);
 const pm=f.input(0);f.clock.advance(300001);await assert.rejects(f.invocations.invoke(pm,'expired'),/expired/);assert.equal(f.calls(),0);
});

test('actual Reviewer role account holds unknown cost while Builder role budget stays untouched',async t=>{
 const f=await crossRoleModelFixture(t,'missing');
 const {id,rowVersion,createdAt,updatedAt,...base}=f.account;void id;void rowVersion;void createdAt;void updatedAt;
 const reviewer=f.budget.createAccount({...base,scope:'ROLE',scopeId:'reviewer',parentId:f.account.id},'review-budget');
 const builder=f.budget.createAccount({...base,scope:'ROLE',scopeId:'builder',parentId:f.account.id},'builder-budget');
 const input={...f.input(2),budget_account_id:reviewer.id};await f.invocations.invoke(input,'review-unknown');
 assert.ok(f.budget.balance(reviewer.id).held>0);assert.equal(f.budget.balance(builder.id).held,0);assert.equal(f.budget.balance(builder.id).spent,0);
 await f.invocations.cancel(input.invocation_id,f.project.id,'cancel');assert.ok(f.budget.balance(reviewer.id).held>0);
 await f.invocations.resumePending();assert.equal(f.calls(),1);
});


test('Strict security uncertainty rejects Reviewer before any external side effect',async t=>{
 let cleanup:(()=>Promise<void>)|undefined;t.after(async()=>cleanup?.());
 const f=await crossRoleModelFixture(t),input=f.input(2),security=secureRuntime(f);cleanup=()=>security.host.shutdown();
 security.policy.roles=['builder','reviewer','pm','planner'];security.refresh();
 await assert.rejects(f.invocations.invoke(input,'strict-role-uncertain'),/SECURITY_GATE_BLOCKED/);
 assert.equal(f.calls(),0);assert.equal(f.gateway.operations.list().length,0);assert.equal(f.budget.balance(f.account.id).held,0);
});
