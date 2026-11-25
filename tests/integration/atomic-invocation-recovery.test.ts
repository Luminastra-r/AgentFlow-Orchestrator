import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {invocationAgentFixture} from '../fixtures/role-invocation-helpers.js';
const worker=fileURLToPath(new URL('../fixtures/atomic-invocation-process-worker.js',import.meta.url));
for(const [mode,code] of [['rollback-prepared',71],['prepared',72],['before-dispatch',73],['sent-before-ack',74],['after-ack',75],['after-evidence',76]] as const){
 test(`atomic invocation process ${mode} distinguishes safe continuation from uncertain remote work`,async t=>{
  const f=await invocationAgentFixture(t),input={...f.input,dispatch_protocol:'ATOMIC_V1' as const},file=join(f.directory,'atomic-input.json');
  writeFileSync(file,JSON.stringify({invocation:input,profiles:f.models.profiles,routes:f.models.routes}));
  const crash=spawnSync(process.execPath,[worker,mode,f.path,file,f.clock.now()],{encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(crash.status,code,crash.stderr);
  const getOps=()=>f.kernel.store.atomic(tx=>tx.list('external_operations'));
  const claim=()=>f.kernel.store.atomic(tx=>tx.repositories.receipts.get(`role-invocation/${input.invocation_id}`));
  if(mode==='rollback-prepared'){assert.equal(claim(),undefined);assert.equal(getOps().length,0);assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_dispatches')).length,0);return;}
  assert.ok(claim());assert.equal(getOps().length,1);const identity=getOps()[0]!.id;
  const unsent=mode==='prepared'||mode==='before-dispatch';
  if(unsent){assert.equal(getOps()[0]!.status,'PREPARED');assert.equal(getOps()[0]!.dispatchCount,0);assert.equal(existsSync(join(f.root,'received-context.json')),false);}
  else assert.equal(getOps()[0]!.dispatchCount,1);
  const stamp=unsent?f.clock.now():new Date(Date.parse(f.clock.now())+7200000).toISOString();
  const recovered=spawnSync(process.execPath,[worker,'recover',f.path,file,stamp],{encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(recovered.status,0,recovered.stderr);assert.equal(getOps().length,1);assert.equal(getOps()[0]!.id,identity);assert.equal(getOps()[0]!.dispatchCount,1);
  const observed=JSON.parse(recovered.stdout) as {resumed:number};
  assert.equal(observed.resumed,unsent||mode==='after-ack'?1:0);
  if(mode==='after-ack')assert.ok(f.invocations.get(input.invocation_id,f.project.id).receipt);
  if(unsent){assert.equal(getOps()[0]!.status,'SUCCEEDED');const received=JSON.parse(readFileSync(join(f.root,'received-context.json'),'utf8'));assert.equal(received.context_hash,f.pkg.content_hash);}
  if(mode==='sent-before-ack')assert.equal(getOps()[0]!.status,'UNKNOWN');
  assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions')).length,1);
  assert.equal(f.kernel.store.atomic(tx=>tx.list('execution_gate_results')).length,0);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
 });
}

test('generic Agent Operation dispatch cannot bypass the invocation transport send authority',async t=>{
 const f=await invocationAgentFixture(t),input={...f.input,dispatch_protocol:'ATOMIC_V1' as const},file=join(f.directory,'bypass-input.json');
 writeFileSync(file,JSON.stringify({invocation:input,profiles:f.models.profiles,routes:f.models.routes}));
 const prepared=spawnSync(process.execPath,[worker,'prepared',f.path,file,f.clock.now()],{encoding:'utf8',windowsHide:true,timeout:15000});assert.equal(prepared.status,72,prepared.stderr);
 const view=f.invocations.get(input.invocation_id,f.project.id),d=view.dispatch!;
 const prompt=(f.invocations as unknown as {agentPrompt(value:typeof input):string}).agentPrompt(input);
 const outcome=await f.orchestrator.operations.dispatch(view.operation!.id,{action:'prompt',sessionId:d.sessionId,prompt},'generic-bypass');
 assert.equal(outcome.status,'UNKNOWN');assert.equal(outcome.dispatchCount,1);
 assert.equal(existsSync(join(f.root,'received-context.json')),false);assert.equal(f.invocations.get(input.invocation_id,f.project.id).dispatch!.result,null);
});
