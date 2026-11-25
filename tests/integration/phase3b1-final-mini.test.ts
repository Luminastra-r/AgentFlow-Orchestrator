import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { finalMiniFixture, completeFiveMiniTasks } from '../fixtures/phase3b1-final-mini-fixture.js';
import { validateCriterionCoverage } from '../../src/application/delivery/criterion-coverage.js';
import { observeApprovedSnapshot } from '../../src/application/delivery/snapshot-verification.js';
import { goalMap } from '../../src/application/delivery/goal-map.js';
import { WorkspaceFence, workspaceIdentity } from '../../src/infrastructure/persistence/sqlite/workspace-fence.js';
import { FakeFormalAcceptance, type FakeIntegrationProof, type FakeHostProofReader } from '../../src/application/delivery/formal-fake.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { openDatabase } from '../../src/infrastructure/persistence/sqlite/database.js';

test('4F-B: formal verifier settlement is guarded, idempotent and generation-bound', async t => {
 const f=await finalMiniFixture(t);
 const acceptance=f.host.fakeAcceptance!;
 const bindings=await completeFiveMiniTasks(f);
 const input=(proofKey:string)=>({planVersionId:f.version.id,contract:f.contract,coverage:f.coverage,bindings,policy:f.policy,root:f.root,proofKey});
 const fenceState=(ownerPart:string)=>(f.db.prepare("SELECT state FROM workspace_fences WHERE owner LIKE ? ORDER BY generation DESC").get(`fake-acceptance/%${ownerPart}%`) as {state?:string}|undefined)?.state??null;
 // A normal proof releases its hold without an operator CLI step.
 const first=acceptance.issue(input('proof-first')) as FakeIntegrationProof;
 assert.equal(fenceState(first.id),'HELD');
 const firstSettle=acceptance.settle(first.id,'RELEASE','formal complete');
 assert.equal(firstSettle.action,'RELEASE');
 assert.equal(firstSettle.state,'RELEASED');
 assert.ok(firstSettle.evidenceId);
 assert.equal(fenceState(first.id),'RELEASED');
 assert.equal(acceptance.settle(first.id,'RELEASE','repeat').action,'ALREADY_SETTLED','repeated release is idempotent');
 assert.equal(acceptance.currentEffectiveness(input(first.id),'none'),'UNKNOWN','no formal receipt exists for arbitrary keys');
 // A newer verifier owns a new generation; the old proof cannot release it.
 const second=acceptance.issue(input('proof-second')) as FakeIntegrationProof;
 assert.equal(acceptance.settle(first.id,'RELEASE','old verifier').action,'ALREADY_SETTLED');
 assert.equal(fenceState(second.id),'HELD');
 assert.equal(acceptance.settle(second.id,'RELEASE','second complete').state,'RELEASED');
 // An independent blocker (for example an open writer Session) forces quarantine.
 const third=acceptance.issue(input('proof-third')) as FakeIntegrationProof;
 acceptance.setReleaseGuard(()=>({safe:false,reason:'managed writer Session is still OPEN'}));
 const blocked=acceptance.settle(third.id,'RELEASE','formal complete');
 assert.equal(blocked.action,'QUARANTINE');
 assert.equal(fenceState(third.id),'QUARANTINED');
 assert.equal(acceptance.currentEffectiveness(input(third.id),'none'),'UNKNOWN','a quarantined verifier cannot claim CURRENT');
 assert.equal(acceptance.settle(third.id,'RELEASE','again').action,'ALREADY_SETTLED');
});

test('five approved tasks reach formal integration, milestones and project readiness at the same fence', async t => {
 const f=await finalMiniFixture(t);
 const acceptance=f.host.fakeAcceptance!;
 const baseInput=(bindings:unknown,proofKey:string)=>({planVersionId:f.version.id,contract:f.contract,coverage:f.coverage,bindings,policy:f.policy,root:f.root,proofKey});
 // Round 1 (syntax failure) and round 2 (missing feature) must be rejected by the
 // formal service as well as by the per-task Gate before any positive proof exists.
 const rejected:string[]=[];
 const bindings=await completeFiveMiniTasks(f,{onRound:round=>{
  const input=baseInput({artifacts:[],checks:[]},f.clock.id());
  const rejectedFormally=(e:{code?:string})=>typeof e.code==='string'&&(e.code.startsWith('FAKE_')||e.code.startsWith('FORMAL_'));
  assert.throws(()=>acceptance.issue(input),rejectedFormally);
  assert.throws(()=>acceptance.project(input,'missing-integration',[],`reject-${round}`),rejectedFormally);
  assert.throws(()=>acceptance.history(`reject-${round}`));
  rejected.push(round);
 }});
 assert.deepEqual(rejected,['SYNTAX','FEATURE']);
 const coverageResult=validateCriterionCoverage(f.kernel,f.evidence,f.version.id,f.contract,f.coverage,bindings);
 assert.equal(coverageResult.valid,true,JSON.stringify(coverageResult.gaps));
 assert.equal(observeApprovedSnapshot(f.kernel,f.evidence,f.version.id,f.contract,f.coverage,bindings,f.root).status,'OBSERVED');
 // Round 3: the proof binds the shared workspace hold, then the three formal layers.
 const proof=acceptance.issue(baseInput(bindings,'proof-request')) as FakeIntegrationProof;
 const input=baseInput(bindings,proof.id);
 assert.equal(proof.scope,'TEST_ONLY_FAKE_HOST');
 assert.equal(proof.rootIdentity,workspaceIdentity(f.root));
 assert.equal(proof.quiescent,true);
 assert.equal(proof.manifest.length,5);
 assert.deepEqual([...proof.checks.map(c=>c.id)].sort(),['json-artifacts-v1','mini-cli-v1']);
 assert.ok(proof.fenceGeneration>0);
 assert.equal(f.db.prepare("SELECT count(*) AS n FROM workspace_fences WHERE state='HELD'").get()?.n,1,'acceptance holds the writer fence');
 const integration=acceptance.integration(input,'mini/integration');
 assert.equal(integration.status,'ACCEPTED');
 for(const milestone of ['MODEL','FEATURE','DELIVERY']) assert.equal(acceptance.milestone(input,milestone,'mini/integration',`mini/milestone-${milestone}`).status,'ACCEPTED');
 const project=acceptance.project(input,'mini/integration',['mini/milestone-MODEL','mini/milestone-FEATURE','mini/milestone-DELIVERY'],'mini/project');
 assert.equal(project.status,'READY_FOR_HUMAN_ACCEPTANCE');
 assert.equal(acceptance.currentEffectiveness(input,'mini/project'),'CURRENT');
 const currentMap=acceptance.map(input,'mini/project');
 assert.equal(currentMap.projectDelivery,'READY_FOR_HUMAN_ACCEPTANCE');
 assert.equal(currentMap.trustScope,'TEST_ONLY_FAKE_HOST');
 // Committed records and their events survive a new database connection; effectiveness
 // still needs the live host proof and is never inferred from history alone.
 const reopened=openDatabase(f.path);t.after(()=>reopened.close());
 const reader=new FakeFormalAcceptance(new ExecutionKernel(new SqliteExecutionStore(reopened),f.kernel.runtime),f.evidence,{scope:'TEST_ONLY_FAKE_HOST',getObservation:()=>{throw Error('unused')},assertIn:()=>{throw Error('unused')}} as FakeHostProofReader);
 assert.equal(reader.history('mini/integration').status,'ACCEPTED');
 const projectRecord=reader.history('mini/project');
 assert.equal(projectRecord.status,'READY_FOR_HUMAN_ACCEPTANCE');
 assert.equal(projectRecord.productionTrust,'PRODUCTION_TRUST_NOT_READY','a test-scoped proof host never claims production trust');
 assert.ok(projectRecord.reviewerSources?.every(source=>source!=='REAL_INDEPENDENT_REVIEWER'),'the fixture Reviewer is never recorded as a real independent Reviewer');
 assert.equal(reopened.prepare("SELECT count(*) AS n FROM events WHERE event_type='delivery.fake_formal_recorded'").get()?.n,5);
 // Round 4: an edit of a delivered artifact invalidates current effectiveness only.
 const artifact=join(f.root,'files2.json'),before=readFileSync(artifact,'utf8');
 writeFileSync(artifact,JSON.stringify({...JSON.parse(before),output:'edited after acceptance'}));
 assert.equal(acceptance.currentEffectiveness(input,'mini/project'),'STALE');
 assert.equal(acceptance.history('mini/project').status,'READY_FOR_HUMAN_ACCEPTANCE','historical acceptance remains immutable');
 const staleMap=acceptance.map(input,'mini/project');
 assert.equal(staleMap.projectDelivery,'STALE');
 const planMap=goalMap(f.kernel.store,f.evidence,f.plan.id);
 assert.ok(planMap.tasks?.every(x=>(x.fog as string)!=='VERIFIED'),'no task is reported VERIFIED from file bytes');
 assert.equal(planMap.projectDelivery,'UNKNOWN');
 writeFileSync(artifact,before);
 assert.equal(acceptance.currentEffectiveness(input,'mini/project'),'CURRENT');
 // The hold is released explicitly; a later writer and verifier can use the workspace.
 acceptance.release(proof.id);
 const fence=new WorkspaceFence(f.db),token=fence.acquire(f.root,'post-acceptance-writer');
 fence.release(token);
});
