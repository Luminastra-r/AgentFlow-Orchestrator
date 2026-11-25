import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { agentFixture, startAgent } from '../fixtures/agent-helpers.js';
import { AgentOrchestrator, SqliteAgentStore, AgentWorkspaceWriterFence } from '../../src/index.js';
import { WorkspaceFence } from '../../src/infrastructure/persistence/sqlite/workspace-fence.js';
import { FakeAcceptanceProofHost } from '../../src/application/delivery/fake-host-proof.js';
import { migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import type { AgentFixture } from '../fixtures/agent-helpers.js';

const rows=(f:AgentFixture)=>f.db.prepare('SELECT identity,owner,generation,state FROM workspace_fences ORDER BY identity').all() as {identity:string;owner:string;generation:number;state:string}[];
function restart(f:AgentFixture){
 const orchestrator=new AgentOrchestrator(new SqliteAgentStore(f.db),f.registry,f.kernel,f.evidence,f.attempts,f.budget,f.gate,f.workspaces,{isolate:async()=>({confirmed:false,method:'NONE',detail:'no OS proof'})});
 orchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
 return orchestrator;
}

test('C2: a hold taken before dispatch is provably unsent and recovers', async t=>{
 const f=await agentFixture(t);
 migrate(f.db,acceptanceMigrations);f.orchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
 const {session,attempt,prompt}=await startAgent(f,'c2a');
 f.attempts.start(attempt.id,f.dsh.id,session.externalSessionId!,'c2a/start');
 const dispatch=f.orchestrator.store.atomic(tx=>f.orchestrator.prepareDispatchIn(tx,attempt.id,session.id,prompt,'c2a/prepare'));
 new AgentWorkspaceWriterFence(f.db).acquire({projectId:f.project.id,taskId:attempt.taskId,attemptId:attempt.id,executionGeneration:attempt.executionGeneration,operationId:dispatch.binding.operationId,sessionId:session.id,workspaceRoot:f.root});
 assert.equal(rows(f).filter(r=>r.state==='HELD').length,1);
 const restarted=restart(f);t.after(()=>restarted.dispose());
 assert.equal(rows(f).filter(r=>r.state==='RELEASED').length,1,'an unsent operation is safely released');
 const sent=await restarted.sendPrepared(dispatch.id,prompt,'c2a/send');
 assert.equal(sent.transportStatus,'SETTLED','recovery may continue a never-sent operation');
});

test('C2: a completed worker whose hold was not released is recovered', async t=>{
 const f=await agentFixture(t);
 migrate(f.db,acceptanceMigrations);f.orchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
 const {session,attempt,prompt}=await startAgent(f,'c2c');
 const dispatch=await f.orchestrator.dispatch(attempt.id,session.id,prompt,'c2c/dispatch');
 assert.equal(dispatch.transportStatus,'SETTLED');
 const released=rows(f).find(r=>r.owner.includes(`|${dispatch.binding.operationId}|`))!;
 new AgentWorkspaceWriterFence(f.db).acquire({projectId:f.project.id,taskId:attempt.taskId,attemptId:attempt.id,executionGeneration:attempt.executionGeneration,operationId:dispatch.binding.operationId,sessionId:session.id,workspaceRoot:f.root});
 assert.equal(rows(f)[0]!.state,'HELD');
 const restarted=restart(f);t.after(()=>restarted.dispose());
 const after=rows(f)[0]!;
 assert.equal(after.state,'RELEASED','a closed session with settled work is quiescent');
 assert.equal(after.generation,released.generation+1);
});

test('C2: a verifier hold left by a crashed composition is quarantined, never unlocked', async t=>{
 const f=await agentFixture(t);
 migrate(f.db,acceptanceMigrations);
 const hold=new WorkspaceFence(f.db).acquire(f.root,'fake-acceptance/crashed-proof');
 new FakeAcceptanceProofHost(f.db,f.kernel,f.evidence,f.project.id,f.root,()=>{});
 const row=rows(f)[0]!;
 assert.equal(row.state,'QUARANTINED');
 assert.equal(row.generation,hold.generation);
 assert.throws(()=>new WorkspaceFence(f.db).acquire(f.root,'later-writer'),/held|quarantined/i);
});

test('C2: a prepared write from an inactive plan version never sends', async t=>{
 const f=await agentFixture(t);
 migrate(f.db,acceptanceMigrations);f.orchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
 const {session,attempt,prompt}=await startAgent(f,'c2e');
 f.attempts.start(attempt.id,f.dsh.id,session.externalSessionId!,'c2e/start');
 const dispatch=f.orchestrator.store.atomic(tx=>f.orchestrator.prepareDispatchIn(tx,attempt.id,session.id,prompt,'c2e/prepare'));
 const before=readdirSync(f.root);
 const task=f.core.getTask(attempt.taskId);
 f.core.transition(task.id,task.rowVersion,'BLOCKED','settled before switch',{quiescent:true},'c2e/settle');
 const next=f.core.createVersion(f.plan.id,f.version.id,f.version.snapshot,'late-plan-v2');
 f.core.approveVersion(next.id,next.rowVersion,next.contentHash,'owner','late-approve');
 f.core.activateVersion(next.id,f.version.id,'late-activate');
 await assert.rejects(f.orchestrator.sendPrepared(dispatch.id,prompt,'c2e/send'),/STALE_EXECUTION|not the current/i);
 assert.equal(rows(f).filter(r=>r.state==='HELD').length,0,'an inactive plan version acquires no hold');
 assert.deepEqual(readdirSync(f.root),before);
});
