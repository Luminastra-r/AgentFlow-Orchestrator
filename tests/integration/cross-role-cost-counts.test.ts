import test from 'node:test';
import assert from 'node:assert/strict';
import { crossRoleModelFixture } from '../fixtures/cross-role-model-helpers.js';

test('one PM one Planner and two Reviewer calls settle by actual role with replay-neutral costs',async t=>{
 const f=await crossRoleModelFixture(t);
 for(const index of [0,1,2,2]){const input=f.input(index);await f.invocations.invoke(input,'cost');await f.invocations.invoke(input,'repeat');}
 assert.equal(f.calls(),4);assert.equal(f.attempts.get(f.scope.attempt_id).assignedRole,'builder');
 const settled=f.budget.ledger().filter(row=>row.kind==='SETTLE');assert.equal(settled.length,4);
 assert.equal(settled.filter(row=>row.roleId==='pm').length,1);assert.equal(settled.filter(row=>row.roleId==='planner').length,1);assert.equal(settled.filter(row=>row.roleId==='reviewer').length,2);assert.equal(settled.filter(row=>row.roleId==='builder').length,0);
 assert.ok(settled.every(row=>row.actualCost!==null&&row.actualCost>0));assert.equal(new Set(settled.map(row=>row.operationId)).size,4);
 const journal=f.gateway.journal.list();assert.ok(settled.every(row=>journal.find(call=>call.operation_id===row.operationId)?.role_id===row.roleId));
 assert.equal(f.budget.balance(f.account.id).held,0);assert.equal(f.budget.balance(f.account.id).spent,settled.reduce((total,row)=>total+row.actualCost!,0));
});
