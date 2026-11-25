import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {crossRoleModelFixture} from '../fixtures/cross-role-model-helpers.js';
const worker=fileURLToPath(new URL('../fixtures/model-result-crash-worker.js',import.meta.url));
function child(args:string[]){return new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{const p=spawn(process.execPath,[worker,...args],{windowsHide:true});let stdout='',stderr='';p.stdout.on('data',v=>stdout+=String(v));p.stderr.on('data',v=>stderr+=String(v));p.once('error',reject);p.once('close',code=>resolve({code,stdout,stderr}));});}
test('model result survives operation-success-before-Invocation-receipt process crash without a second HTTP call or ledger charge',async t=>{
 const f=await crossRoleModelFixture(t),input=f.input(2),file=join(f.directory,'result-crash.json');
 writeFileSync(file,JSON.stringify({invocation:input,profiles:f.models.profiles,routes:f.models.routes,origin:f.provider.securityContext!().origin}));
 const crash=await child(['crash',f.path,file,f.clock.now()]);assert.equal(crash.code,81,crash.stderr);
 const before=f.invocations.get(input.invocation_id,f.project.id);assert.equal(before.operation!.status,'SUCCEEDED');assert.equal(before.receipt,null);assert.equal(f.calls(),1);
 const response=f.kernel.store.atomic(tx=>tx.list('evidence_records').find(e=>e.operationId===before.operation!.id&&e.evidenceType==='ROLE_MODEL_RESPONSE'));assert.ok(response);assert.equal(f.evidence.inspect(response).valid,true);
 const spent=f.budget.balance(f.account.id).spent,ledger=f.kernel.store.atomic(tx=>tx.list('budget_ledger_entries').length);
 const recovered=await child(['recover',f.path,file,f.clock.now()]);assert.equal(recovered.code,0,recovered.stderr);assert.ok(f.invocations.get(input.invocation_id,f.project.id).receipt);assert.equal(f.calls(),1);assert.equal(f.budget.balance(f.account.id).spent,spent);assert.equal(f.kernel.store.atomic(tx=>tx.list('budget_ledger_entries').length),ledger);
});
