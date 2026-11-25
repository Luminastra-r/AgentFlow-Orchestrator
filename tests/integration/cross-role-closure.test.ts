import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { crossRoleFixture } from '../fixtures/cross-role-closure.js';

async function publish(f:Awaited<ReturnType<typeof crossRoleFixture>>,invocationId:string,parent:string|null){
 f.collect();const view=f.invocations.get(invocationId,f.project.id);assert.equal(view.operation?.status,'SUCCEEDED');
 const records=f.kernel.store.atomic(tx=>tx.list('evidence_records').filter(e=>e.attemptId===f.a.id));
 const artifacts=records.filter(e=>e.evidenceType==='FILE_ARTIFACT'&&e.operationId===view.operation!.id);assert.equal(artifacts.length,1);
 const manifest=records.filter(e=>e.evidenceType==='FILE_MANIFEST').at(-1)!;
 const snapshot=f.kernel.runtime.hash(artifacts.map(e=>({id:e.id,hash:e.contentHash})).sort((a,b)=>a.id.localeCompare(b.id)));
 const command=spawnSync(process.execPath,['-e',"const fs=require('fs');const a=JSON.parse(fs.readFileSync(process.argv[1]));if(!a.inputId||!a.inputHash||!a.output)process.exit(1)",join(f.root,'output.json')],{encoding:'utf8',windowsHide:true});assert.equal(command.status,0,command.stderr);
 const report=f.evidence.recorder('SYSTEM_VERIFICATION','fake-test-runner').record({attemptId:f.a.id,operationId:view.operation!.id,evidenceType:'TEST_REPORT',content:{checkId:'artifact-test',passed:command.status===0,snapshotDigest:snapshot,exitCode:command.status,command:'node deterministic artifact check'}},f.clock.id());f.evidence.verify(report.id);
 const input={invocation_id:invocationId,project_id:f.project.id,artifact_evidence_ids:artifacts.map(e=>e.id),manifest_evidence_id:manifest.id,test_evidence_ids:[report.id],parent_result_set_id:parent};const result=f.results.create(input,f.clock.id());assert.equal(f.results.create(input,f.clock.id()).id,result.id);return result;
}
function responseId(view:Awaited<ReturnType<Awaited<ReturnType<typeof crossRoleFixture>>['edge']>>['view']){return (view.receipt as {model_response_evidence_id:string}).model_response_evidence_id;}

test('all five Handoff edges execute one approved Task through four roles, one repair and original deterministic Gate',async t=>{
 const f=await crossRoleFixture(t);
 const initialGate=f.gate.submit(f.a.id,'No worker claim can establish completion','initial-missing');assert.notEqual(initialGate.status,'ACCEPTED');
 const pmPkg=f.assemble('pm'),pmId=f.clock.id();await f.invocations.invoke({invocation_id:pmId,dispatch_protocol:'ATOMIC_V1',scope:f.scope,role_contract_id:f.roles.pm!.id,context_package_id:pmPkg.id,budget_account_id:f.account.id,estimated_cost:500000,source_authorization_reference:f.version.id,deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),max_output_tokens:100,timeout_ms:2000},'initial-pm');
 const planner=await f.edge('pm','planner',[],pmId);assert.equal(planner.view.operation?.executionRoleId,'planner');assert.equal(planner.view.operation?.status,'SUCCEEDED',JSON.stringify(planner.view));
 const builder=await f.edge('planner','builder',[],planner.id,f.builderHandoff);const first=await publish(f,builder.id,null);const originalBytes=readFileSync(join(f.root,'output.json'),'utf8');
 const review1=await f.edge('builder','reviewer',[first.id],builder.id);const report1=f.results.review({invocation_id:review1.id,project_id:f.project.id,result_set_id:first.id,provider_response_evidence_id:responseId(review1.view)},'review-first');
 assert.equal(f.host.assembly().execution_verification,'AGENT_EXECUTION_FAKE_VERIFIED');
 const rejected=f.gate.submit(f.a.id,'Reviewer requests changes','review-reject');assert.notEqual(rejected.status,'ACCEPTED');assert.notEqual(f.core.getTask(f.task.id).status,'COMPLETED');
 const pm1=await f.edge('reviewer','pm',[report1.id],review1.id);
 const repair=await f.edge('pm','builder',[],pm1.id);const second=await publish(f,repair.id,first.id);assert.notEqual(readFileSync(join(f.root,'output.json'),'utf8'),originalBytes);
 const review2=await f.edge('builder','reviewer',[second.id],repair.id);f.evidence.recorder('AGENT_SELF_REPORT','worker-summary').record({attemptId:f.a.id,operationId:review2.view.operation!.id,evidenceType:'REVIEW_REPORT',content:{verdict:'PASS',result_set_id:second.id}},'forged-self-report');assert.notEqual(f.gate.submit(f.a.id,'Raw model/self report PASS is not verified review','before-parsed-review').status,'ACCEPTED');const report2=f.results.review({invocation_id:review2.id,project_id:f.project.id,result_set_id:second.id,provider_response_evidence_id:responseId(review2.view)},'review-second');
 const pm2=await f.edge('reviewer','pm',[report2.id],review2.id);
 const accepted=f.gate.submit(f.a.id,'All externally observed facts now ready','final-accept');assert.equal(accepted.status,'ACCEPTED',JSON.stringify(accepted));assert.equal(f.core.getTask(f.task.id).status,'COMPLETED');assert.equal(f.attempts.get(f.a.id).assignedRole,'builder');
 const ops=f.kernel.store.atomic(tx=>tx.list('external_operations').filter(o=>o.attemptId===f.a.id));assert.equal(ops.length,8);assert.deepEqual(ops.map(o=>o.executionRoleId).sort(),['builder','builder','planner','pm','pm','pm','reviewer','reviewer'].sort());
 const spent=f.gateway.journal.list();assert.equal(spent.length,6);assert.equal(spent.filter(c=>c.role_id==='reviewer').length,2);assert.deepEqual(new Set(f.rolesSeen),new Set(['planner','reviewer','pm']));
 assert.equal(f.permissions.check({role_contract_id:f.roles.reviewer!.id,scope:f.scope,action:'MODIFY_SOURCE_CODE',path:join(f.root,'output.json')}).allowed,false);
 assert.equal(f.permissions.check({role_contract_id:f.roles.pm!.id,scope:f.scope,action:'APPROVE_PLAN' as never}).allowed,false);
 const budgets=Object.fromEntries(Object.entries(f.roleBudgets).map(([role,account])=>[role,f.budget.balance(account.id).spent]));assert.deepEqual(budgets,{pm:45,planner:15,builder:0,reviewer:30});const links=f.db.prepare("SELECT result FROM command_receipts WHERE key LIKE 'handoff-execution-link/%'").all();assert.equal(links.length,7);assert.ok(links.every(row=>JSON.parse(String(row.result)).source_invocation_id));
 const before=f.calls();await f.invocations.invoke(pm2.view.invocation,'repeat');assert.equal(f.calls(),before);assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('a provider PASS for an old ResultSet cannot be rebound to new outputs even with both sets in Reviewer Context',async t=>{
 const f=await crossRoleFixture(t,{reviewOldTarget:true});f.gate.submit(f.a.id,'initial missing evidence','negative-initial');
 const planner=await f.edge('pm','planner'),builder=await f.edge('planner','builder',[],planner.id,f.builderHandoff),first=await publish(f,builder.id,null);
 const review1=await f.edge('builder','reviewer',[first.id],builder.id),report1=f.results.review({invocation_id:review1.id,project_id:f.project.id,result_set_id:first.id,provider_response_evidence_id:responseId(review1.view)},'old-reject');
 assert.notEqual(f.gate.submit(f.a.id,'review request changes','old-request-change').status,'ACCEPTED');
 const pm=await f.edge('reviewer','pm',[report1.id],review1.id),repair=await f.edge('pm','builder',[],pm.id),second=await publish(f,repair.id,first.id);
 const staleReview=await f.edge('builder','reviewer',[first.id,second.id],repair.id);
 assert.throws(()=>f.results.review({invocation_id:staleReview.id,project_id:f.project.id,result_set_id:second.id,provider_response_evidence_id:responseId(staleReview.view)},'rebind-old-pass'),/Provider reviewed another result snapshot/);
 f.results.review({invocation_id:staleReview.id,project_id:f.project.id,result_set_id:first.id,provider_response_evidence_id:responseId(staleReview.view)},'archive-old-pass');
 const outcome=f.gate.submit(f.a.id,'Old PASS is not new acceptance','new-still-unreviewed');assert.notEqual(outcome.status,'ACCEPTED');assert.notEqual(f.core.getTask(f.task.id).status,'COMPLETED');
 assert.throws(()=>f.results.review({invocation_id:staleReview.id,project_id:f.project.id,result_set_id:second.id,provider_response_evidence_id:responseId(staleReview.view)},'again'),/Provider reviewed another result snapshot/);
});


test('ResultSet publication refuses an unconfirmed current Session despite a historical quiescent log',async t=>{
 const f=await crossRoleFixture(t,{noClose:true});
 f.evidence.recorder('RUNTIME_OBSERVATION','historical-session').record({attemptId:f.a.id,operationId:null,evidenceType:'AGENT_EXECUTION_LOG',content:{attemptId:f.a.id,quiescent:true,basis:'Historical protocol close is not current dispatch stop'}},'old-quiescent');
 const builder=await f.edge('planner','builder',[],undefined,f.builderHandoff);assert.equal(builder.view.operation?.status,'SUCCEEDED');assert.equal(builder.view.session?.status,'UNKNOWN');
 assert.throws(()=>f.results.create({invocation_id:builder.id,project_id:f.project.id,artifact_evidence_ids:[],manifest_evidence_id:f.clock.id(),test_evidence_ids:[],parent_result_set_id:null},'no-current-stop'),/Current Builder dispatch session must be confirmed closed/);
 assert.equal(f.kernel.store.atomic(tx=>tx.list('evidence_records').filter(e=>e.evidenceType==='ROLE_RESULT_SET').length),0);
 assert.notEqual(f.gate.submit(f.a.id,'Historical close cannot accept current unknown Session','no-current-stop-gate').status,'ACCEPTED');
});
