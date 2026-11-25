import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { finalMiniFixture } from '../fixtures/phase3b1-final-mini-fixture.js';
import { agentFixture, startAgent } from '../fixtures/agent-helpers.js';
import { AgentOrchestrator, SqliteAgentStore, AgentWorkspaceWriterFence } from '../../src/index.js';
import { WorkspaceFence } from '../../src/infrastructure/persistence/sqlite/workspace-fence.js';
import { migrate, acceptanceMigrations, openDatabase } from '../../src/infrastructure/persistence/sqlite/database.js';
import type { FakeFormalInput } from '../../src/application/delivery/formal-fake.js';

const envelope=(taskKey:string)=>JSON.stringify({protocol:'agentflow-fake-context-v1',role_instructions:{role_id:'builder'},task_constraints:{},data_only:[{source_type:'TASK',content:{spec:{key:taskKey,executionContract:{inputManifest:[{id:'file-0',contentHash:'a'.repeat(64)}]}}}}],context_package_id:'pkg',context_hash:'h'});
const fenceRows=(db:DatabaseSync)=>db.prepare('SELECT identity,owner,generation,state FROM workspace_fences ORDER BY identity').all() as {identity:string;owner:string;generation:number;state:string}[];
async function waitHeld(db:DatabaseSync){for(let i=0;i<300;i++){if(fenceRows(db).some(r=>r.state==='HELD'))return;await new Promise(r=>setTimeout(r,10));}throw Error('Writer fence was not held');}
function openSessionOf(f:Awaited<ReturnType<typeof finalMiniFixture>>){return f.session.id;}
function formalInput(f:Awaited<ReturnType<typeof finalMiniFixture>>,proofKey:string):FakeFormalInput{return {planVersionId:f.version.id,contract:f.contract,coverage:f.coverage,policy:f.policy,bindings:{artifacts:[],checks:[]},root:f.root,proofKey};}

test('A-T1/T3: a managed writer hold blocks formal acceptance even for a different invocation key', async t=>{
 const f=await finalMiniFixture(t,{delayMs:400});
 const pending=f.agents.dispatch(f.a.id,openSessionOf(f),envelope('files'),'at1/writer');
 await waitHeld(f.db);
 assert.equal(fenceRows(f.db).filter(r=>r.state==='HELD').length,1);
 assert.throws(()=>f.host.fakeAcceptance!.issue(formalInput(f,'at1/acceptance')),/WORKSPACE_BUSY|held|quarantined/i);
 await pending;
 assert.equal(fenceRows(f.db).filter(r=>r.state==='HELD').length,0,'the writer releases only after a confirmed close');
 // The verifier can now take the same workspace hold; the failure comes later, from coverage.
 assert.throws(()=>f.host.fakeAcceptance!.issue(formalInput(f,'at1/acceptance')),(e:{code?:string})=>e.code==='FAKE_COVERAGE');
});

test('A-T2: an acceptance hold prevents any new writer from sending or writing', async t=>{
 const f=await finalMiniFixture(t,{delayMs:20});
 const before=readdirSync(f.root);
 const hold=new WorkspaceFence(f.db).acquire(f.root,'fake-acceptance/at2');
 await assert.rejects(f.agents.dispatch(f.a.id,openSessionOf(f),envelope('files'),'at2/writer'),/WORKSPACE_BUSY|held|quarantined/i);
 const rows=f.agents.store.atomic(tx=>tx.agentList('agent_dispatches'));
 assert.equal(rows.length,0,'no dispatch was registered for a blocked writer');
 const ops=f.kernel.store.atomic(tx=>tx.list('external_operations').filter(o=>o.operationType==='AGENT_DISPATCH'));
 assert.equal(ops.length,1);
 assert.equal(ops[0]!.status,'CANCELLED','the unsent operation is cancelled, not left replayable');
 assert.deepEqual(readdirSync(f.root),before,'no external write occurred');
 new WorkspaceFence(f.db).release(hold);
});

test('A-T3: two writers with different keys cannot hold the same workspace', async t=>{
 const f=await finalMiniFixture(t,{delayMs:400});
 const tasks=f.core.tasks(f.version.id),second=tasks.find(x=>x.spec.key==='files2')!;
 const a2=f.attempts.create(second.id,'builder','at3/attempt');
 const s2=await f.agents.createSession(f.project.id,f.profile.id,'closure','at3/session');
 const first=f.agents.dispatch(f.a.id,openSessionOf(f),envelope('files'),'at3/a');
 await waitHeld(f.db);
 await assert.rejects(f.agents.dispatch(a2.id,s2.id,envelope('files2'),'at3/b'),/WORKSPACE_BUSY|held|quarantined/i);
 await first;
 assert.equal(fenceRows(f.db).filter(r=>r.state==='HELD').length,0);
});

test('A-T4: an old execution generation cannot resume a prepared write', async t=>{
 const f=await finalMiniFixture(t,{delayMs:20});
 const tasks=f.core.tasks(f.version.id),second=tasks.find(x=>x.spec.key==='files2')!;
 const a2=f.attempts.create(second.id,'builder','at4/attempt');
 const s2=await f.agents.createSession(f.project.id,f.profile.id,'closure','at4/session');
 f.attempts.start(a2.id,f.profile.adapterType,s2.externalSessionId!,'at4/start');
 const dispatch=f.agents.store.atomic(tx=>f.agents.prepareDispatchIn(tx,a2.id,s2.id,envelope('files2'),'at4/prepare'));
 const before=readdirSync(f.root);
 f.db.prepare("UPDATE execution_heads SET data=json_set(data,'$.generation',json_extract(data,'$.generation')+1) WHERE json_extract(data,'$.taskId')=?").run(second.id);
 await assert.rejects(f.agents.sendPrepared(dispatch.id,envelope('files2'),'at4/send'),/STALE_EXECUTION|not the current/i);
 assert.equal(fenceRows(f.db).filter(r=>r.state==='HELD').length,0,'a stale generation never acquires a hold');
 assert.deepEqual(readdirSync(f.root),before);
});

test('A-T5: lost execution keeps the hold and a restart quarantines it', async t=>{
 const f=await finalMiniFixture(t,{mode:'response-lost'});
 const dispatch=await f.agents.dispatch(f.a.id,openSessionOf(f),envelope('files'),'at5/writer');
 assert.equal(dispatch.transportStatus,'UNKNOWN');
 const held=fenceRows(f.db).filter(r=>r.state==='HELD');
 assert.equal(held.length,1,'unknown execution keeps a conservative hold');
 f.agents.recover();
 assert.equal(fenceRows(f.db).filter(r=>r.state==='HELD').length,1,'in-process recovery never unlocks a live hold');
 assert.throws(()=>f.host.fakeAcceptance!.issue(formalInput(f,'at5/acceptance')),/WORKSPACE_BUSY|held|quarantined/i);
 const restarted=new AgentOrchestrator(new SqliteAgentStore(f.db),f.registry,f.kernel,f.evidence,f.attempts,f.budget,f.gate,f.agents.workspaces,f.agents.isolation);
 restarted.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
 restarted.dispose();
 assert.equal(fenceRows(f.db).filter(r=>r.state==='QUARANTINED').length,1,'a restart cannot prove quiescence and quarantines the hold');
});

test('A-T6: a confirmed close releases the hold and the next writer gets a new generation', async t=>{
 const f=await finalMiniFixture(t,{delayMs:20});
 const first=await f.agents.dispatch(f.a.id,openSessionOf(f),envelope('files'),'at6/first');
 assert.equal(first.transportStatus,'SETTLED');
 const rowsAfterFirst=fenceRows(f.db).filter(r=>r.owner.startsWith('agent-writer|v1|'));
 assert.equal(rowsAfterFirst.length,1);
 assert.equal(rowsAfterFirst[0]!.state,'RELEASED');
 const generation=rowsAfterFirst[0]!.generation;
 const tasks=f.core.tasks(f.version.id),second=tasks.find(x=>x.spec.key==='files2')!;
 const a2=f.attempts.create(second.id,'builder','at6/attempt');
 const s2=await f.agents.createSession(f.project.id,f.profile.id,'closure','at6/session');
 await f.agents.dispatch(a2.id,s2.id,envelope('files2'),'at6/second');
 const rows=fenceRows(f.db).filter(r=>r.owner.startsWith('agent-writer|v1|'));
 assert.equal(rows.length,1,'one workspace has one persisted fence row');
 assert.equal(rows[0]!.state,'RELEASED');
 assert.equal(rows[0]!.generation,generation+1,'the released generation advances');
});

test('A-T7: writers cannot be wired to a different fence database and every dispatch is registered', async t=>{
 const f=await agentFixture(t);
 migrate(f.db,acceptanceMigrations);
 const other=openDatabase(join(f.directory,'other-fence.db'));t.after(()=>other.close());
 assert.throws(()=>f.orchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(other)),/WRITER_FENCE_DATABASE|share/i);
 f.orchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
 const {session,attempt,prompt}=await startAgent(f,'at7');
 const dispatch=await f.orchestrator.dispatch(attempt.id,session.id,prompt,'at7/dispatch');
 assert.equal(dispatch.transportStatus,'SETTLED');
 const rows=f.db.prepare('SELECT owner,state FROM workspace_fences').all();
 assert.ok(rows.some(r=>String(r.owner).startsWith('agent-writer|v1|')));
 const dispatches=f.orchestrator.store.atomic(tx=>tx.agentList('agent_dispatches'));
 for(const d of dispatches.filter(x=>x.transportStatus!=='PREPARED')){
  const registration=rows.find(r=>String(r.owner).startsWith('agent-writer|v1|')&&String(r.owner).includes(`|${d.binding.operationId}|`));
  assert.ok(registration,'every dispatched writer has a registered fence owner');
 }
});
