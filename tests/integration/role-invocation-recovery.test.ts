import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync,readFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { invocationAgentFixture } from '../fixtures/role-invocation-helpers.js';
const worker=fileURLToPath(new URL('../fixtures/role-invocation-process-worker.js',import.meta.url));
const cases=[['before-claim',61,1,0],['after-claim',62,1,0],['accepted-before-ack',63,1,1],['after-ack',64,1,1],['after-evidence',65,1,1]] as const;
for(const [mode,exit,sessions,operations] of cases)test(`Invocation process crash ${mode} preserves durable ownership without duplicate replay`,async t=>{
 const f=await invocationAgentFixture(t),file=join(f.directory,'invocation-crash-input.json');
 writeFileSync(file,JSON.stringify({invocation:f.input,profiles:f.models.profiles,routes:f.models.routes}));
 const crash=spawnSync(process.execPath,[worker,mode,f.path,file,f.clock.now()],{encoding:'utf8',windowsHide:true,timeout:15000});
 assert.equal(crash.status,exit,crash.stderr);
 assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions').length),sessions);
 const before=f.kernel.store.atomic(tx=>tx.list('external_operations'));assert.equal(before.length,operations);
 const claim=f.kernel.store.atomic(tx=>tx.repositories.receipts.get(`role-invocation/${f.input.invocation_id}`));
 assert.equal(!!claim,mode!=='before-claim');
 const received=join(f.root,'received-context.json');
 assert.equal(existsSync(received),operations===1);
 if(operations===1){const wire=JSON.parse(readFileSync(received,'utf8'));assert.equal(wire.context_package_id,f.pkg.id);assert.equal(wire.context_hash,f.pkg.content_hash);}
 assert.equal(f.kernel.store.atomic(tx=>tx.list('execution_gate_results').length),0);
 if(mode==='accepted-before-ack')assert.equal(before[0]!.status,'DISPATCHING');
 if(mode==='after-ack'||mode==='after-evidence')assert.equal(before[0]!.status,'SUCCEEDED');
 if(mode==='after-evidence'){
  const artifact=f.kernel.store.atomic(tx=>tx.list('evidence_records').find(e=>e.evidenceType==='FILE_ARTIFACT'));
  assert.ok(artifact);assert.equal(artifact.attemptId,f.a.id);assert.equal(artifact.evidenceSource,'RUNTIME_OBSERVATION');assert.equal(f.evidence.inspect(artifact).valid,true);
 }
 f.clock.advance(2*60*60*1000);
 // New process, fresh adapter objects and expired Context: historical claimed work is never resubmitted.
 const recovery=spawnSync(process.execPath,[worker,'recover',f.path,file,f.clock.now()],{encoding:'utf8',windowsHide:true,timeout:15000});
 if(mode==='before-claim'){assert.notEqual(recovery.status,0);assert.match(recovery.stderr,/expired|current|stale/i);}
 else assert.equal(recovery.status,0,recovery.stderr);
 assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions').length),sessions);
 assert.equal(f.kernel.store.atomic(tx=>tx.list('external_operations').length),operations);
 assert.equal(f.kernel.store.atomic(tx=>tx.list('execution_gate_results').length),0);
 const recoveredClaim=f.kernel.store.atomic(tx=>tx.repositories.receipts.get(`role-invocation/${f.input.invocation_id}`));
 assert.deepEqual(recoveredClaim,claim);
 for(const op of f.kernel.store.atomic(tx=>tx.list('external_operations'))){assert.equal(op.attemptId,f.a.id);assert.equal(f.attempts.get(op.attemptId).planVersionId,f.version.id);assert.equal(op.dispatchCount,1);}
 if(mode==='accepted-before-ack')assert.equal(f.kernel.store.atomic(tx=>tx.list('external_operations')[0]!.status),'UNKNOWN');
 assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);assert.equal(f.db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
});
