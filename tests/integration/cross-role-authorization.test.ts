import test from 'node:test';
import assert from 'node:assert/strict';
import { crossRoleModelFixture } from '../fixtures/cross-role-model-helpers.js';

test('Atomic readonly roles use actual operation and ledger roles without rewriting Builder Attempt',async t=>{
 const f=await crossRoleModelFixture(t);
 for(let i=0;i<3;i++){const input=f.input(i),result=await f.invocations.invoke(input,'cross-role');assert.equal(result.operation?.status,'SUCCEEDED');assert.equal(result.operation?.executionRoleId,f.roles[i]!.role_id);assert.equal(result.operation?.invocationId,input.invocation_id);const rows=f.kernel.store.atomic(tx=>tx.list('budget_ledger_entries').filter(l=>l.operationId===result.operation!.id));assert.ok(rows.length>0);assert.ok(rows.every(l=>l.roleId===f.roles[i]!.role_id));await f.invocations.invoke(input,'replay');}
 assert.equal(f.attempts.get(f.scope.attempt_id).assignedRole,'builder');assert.equal(f.calls(),3);
 assert.equal(f.gateway.journal.list().length,3);assert.ok(f.db.prepare('SELECT COUNT(*) n FROM security_execution_permits WHERE consumed_at IS NOT NULL').get()?.n===3);
 assert.throws(()=>f.permissions.require({role_contract_id:f.roles[2]!.id,scope:f.scope,action:'MODIFY_SOURCE_CODE',path:f.directory}),/denied/);
 assert.throws(()=>f.permissions.require({role_contract_id:f.roles[0]!.id,scope:f.scope,action:'APPROVE_PLAN'}),/denied/);
});

test('Atomic cross-role UNKNOWN retains original budget and never replays as unsent',async t=>{
 const f=await crossRoleModelFixture(t,'missing'),input=f.input(2);await f.invocations.invoke(input,'unknown');
 const before=f.invocations.get(input.invocation_id,f.project.id);assert.equal(before.operation?.status,'UNKNOWN');assert.ok(f.budget.balance(f.account.id).held>0);
 await f.invocations.resumePending();await f.invocations.invoke(input,'again');assert.equal(f.calls(),1);assert.equal(f.invocations.get(input.invocation_id,f.project.id).operation?.id,before.operation?.id);
});


test('Legacy calls cannot use cross-role authorization and rejected roles produce no side effect',async t=>{
 const f=await crossRoleModelFixture(t),{dispatch_protocol,...legacy}=f.input(2);void dispatch_protocol;
 await assert.rejects(f.invocations.invoke(legacy,'legacy-reviewer'),/Invocation role must own Attempt/);
 assert.equal(f.calls(),0);assert.equal(f.gateway.journal.list().length,0);
});
