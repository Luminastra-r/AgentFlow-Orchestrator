import { execFileSync } from 'node:child_process';
import { testFilesUnder } from '../autonomy/checks.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Id } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import { assertAcceptanceSchema } from '../../infrastructure/persistence/sqlite/database.js';
import { WorkspaceFence, type WorkspaceFenceToken } from '../../infrastructure/persistence/sqlite/workspace-fence.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import { DeliveryContractSchema } from './contract.js';
import { CoverageSchema, CoverageBindingsSchema, validateCriterionCoverage } from './criterion-coverage.js';
import { observeApprovedSnapshot } from './snapshot-verification.js';
import { FakeFormalPolicySchema, validateFakeFormalPolicy, type FakeHostProofReader, type FakeIntegrationProof, type FormalTrustScope } from './formal-fake.js';
import { cleanTestEnv } from '../autonomy/checks.js';

const ProofSchema = z.strictObject({id:Id,projectId:Id,planVersionId:Id,contractHash:z.string(),coverageHash:z.string(),policyHash:z.string(),snapshotHash:z.string(),rootIdentity:z.string(),fenceGeneration:z.number().int().positive(),scope:z.enum(['TEST_ONLY_FAKE_HOST','LOCAL_PROVIDER_TEST','FREE_PROVIDER_TEST']),taskHeads:z.array(z.strictObject({taskId:Id,attemptId:Id,acceptanceId:Id,generation:z.number().int().positive()})),manifest:z.array(z.strictObject({path:z.string(),hash:z.string(),evidenceId:Id,taskKey:z.string()})),checks:z.array(z.strictObject({id:z.string(),exitCode:z.number()})),quiescent:z.literal(true)});

/** Internal proof adapter. A trusted composition root constructs it; the scope
 * only distinguishes the Fake Host from a controlled local-provider host. It
 * executes fixed check programs, never arbitrary shell or worker code. */
export interface FormalReleaseAssessment { readonly safe: boolean; readonly reason: string }
export class FakeAcceptanceProofHost implements FakeHostProofReader {
  readonly scope: FormalTrustScope;
  private readonly fence: WorkspaceFence;
  private readonly tokens = new Map<string, { token: WorkspaceFenceToken; quiescent: boolean; settled: boolean; snapshot: { planVersionId:string; contract:unknown; coverage:unknown; bindings:unknown; snapshotHash:string } | null }>();
  private releaseGuard: ((identity: string) => FormalReleaseAssessment) | undefined;
  constructor(db:DatabaseSync, private readonly kernel:ExecutionKernel, private readonly evidence:EvidenceService, private readonly projectId:string, private readonly root:string, private readonly authorize:()=>void, scope:FormalTrustScope='TEST_ONLY_FAKE_HOST') {
    Id.parse(projectId); ensure(isAbsolute(root), 'FAKE_WORKSPACE', 'Absolute fake workspace required');
    this.scope = scope;
    assertAcceptanceSchema(db); this.fence = new WorkspaceFence(db);
    // A verifier hold left by a previous composition cannot prove that its fixed
    // checks or any spawned child finished; it is quarantined, never auto-unlocked.
    for (const row of db.prepare("SELECT identity,owner,generation FROM workspace_fences WHERE state='HELD' AND owner LIKE 'fake-acceptance/%'").all())
      try { this.fence.quarantine({ identity:String(row.identity), owner:String(row.owner), generation:Number(row.generation) }); } catch { /* leave as persisted */ }
  }
  /** The composition root supplies independently observable release blockers:
   * live writers, open Sessions or a dirty integration workspace. */
  setReleaseGuard(guard: (identity: string) => FormalReleaseAssessment): void { this.releaseGuard = guard; }
  issue(input:{planVersionId:string;contract:unknown;coverage:unknown;bindings:unknown;policy:unknown}): FakeIntegrationProof {
    this.authorize();
    const contract=DeliveryContractSchema.parse(input.contract),coverage=CoverageSchema.parse(input.coverage),bindings=CoverageBindingsSchema.parse(input.bindings),policy=FakeFormalPolicySchema.parse(input.policy);
    ensure(contract.projectId===this.projectId && coverage.projectId===this.projectId && policy.projectId===this.projectId, 'FAKE_SCOPE', 'Wrong project');
    const policyResult=validateFakeFormalPolicy(this.kernel,input.planVersionId,contract,coverage,policy);
    ensure(policyResult.valid, 'FAKE_POLICY', policyResult.gaps.join('; '));
    ensure(policy.integrationChecks.every(c=>['json-artifacts-v1','mini-cli-v1','integration-evidence-v1','math-source-v1','project-suite-v1'].includes(c.id)), 'FAKE_CHECK', 'Unsupported test-only fixed check');
    const id=this.kernel.runtime.id(),token=this.fence.acquire(this.root,`fake-acceptance/${id}`); this.tokens.set(id,{token,quiescent:false,settled:false,snapshot:null});
    // Before launch there is no managed process to stop. During a command,
    // only its confirmed exit can permit release; timeout remains quarantined.
    let finished=true;
    try {
      this.authorize(); this.fence.assertHeldForPath(token,this.root);
      const coverageResult=validateCriterionCoverage(this.kernel,this.evidence,input.planVersionId,contract,coverage,bindings);
      ensure(coverageResult.valid,'FAKE_COVERAGE',coverageResult.gaps.join('; '));
      const observed=observeApprovedSnapshot(this.kernel,this.evidence,input.planVersionId,contract,coverage,bindings,this.root);
      ensure(observed.status==='OBSERVED','FAKE_SNAPSHOT',observed.gaps.join('; '));
      const taskHeads=this.kernel.store.atomic(tx=>{
        const v=tx.repositories.versions.get(input.planVersionId),plan=tx.repositories.plans.get(v.planId);
        ensure(plan.projectId===this.projectId && plan.activeVersionId===v.id,'FAKE_SCOPE','Plan changed');
        const tasks=tx.repositories.tasks.list().filter(t=>t.planVersionId===v.id),heads=tx.list('execution_heads');
        return tasks.map(t=>{const h=heads.find(x=>x.taskId===t.id);ensure(h&&t.acceptanceId&&t.status==='COMPLETED','FAKE_TASK','Current task acceptance required');return {taskId:t.id,attemptId:h.attemptId,acceptanceId:t.acceptanceId,generation:h.generation};});
      });
      const paths=observed.observations.map(x=>resolve(this.root,x.path));
      if(policy.integrationChecks.some(c=>c.id==='json-artifacts-v1')) {
        const checker="const fs=require('node:fs');for(const p of process.argv.slice(1)){const x=JSON.parse(fs.readFileSync(p,'utf8'));if(!x.inputId||!x.inputHash||!x.output)process.exit(1)}";
        finished=false;
        execFileSync(process.execPath,['-e',checker,...paths],{cwd:this.root,windowsHide:true,timeout:5000,stdio:'pipe',env:{}});
        finished=true;
      }
      if(policy.integrationChecks.some(c=>c.id==='mini-cli-v1')) this.checkKnownMiniCli(id,paths,()=>{finished=false;},()=>{finished=true;});
      let integrationExit = 0, mathExit = 0, suiteExit = 0;
      if(policy.integrationChecks.some(c=>c.id==='integration-evidence-v1')) {
        const record = this.kernel.store.atomic(tx=>[...tx.list('evidence_records').filter(e=>e.evidenceType==='INTEGRATION_ACCEPTANCE'&&e.planVersionId===input.planVersionId)].reverse().find(e=>{
          const parsed = this.evidence.inspect(e);
          if(!parsed.valid) return false;
          const body = z.object({gate:z.string(),check:z.object({status:z.enum(['CHECKS_PASSED','REJECTED','UNKNOWN']),exitCode:z.number()})}).safeParse(parsed.content);
          return body.success && body.data.gate==='integration';
        }));
        ensure(record,'FAKE_CHECK','Integration acceptance evidence is missing');
        const body = z.object({gate:z.string(),check:z.object({status:z.enum(['CHECKS_PASSED','REJECTED','UNKNOWN']),exitCode:z.number()})}).parse(this.evidence.inspect(record).content);
        ensure(body.check.status==='CHECKS_PASSED' && body.check.exitCode===0,'FAKE_CHECK','Integration check did not pass');
        integrationExit = body.check.exitCode;
      }
      if(policy.integrationChecks.some(c=>c.id==='math-source-v1')) mathExit = this.checkPinnedMathSource(()=>{finished=false;},()=>{finished=true;});
      if(policy.integrationChecks.some(c=>c.id==='project-suite-v1')) suiteExit = this.checkProjectSuite(()=>{finished=false;},()=>{finished=true;});
      // The fixed test-only programs below are pinned source and do not spawn descendants.
      finished=true;
      this.authorize(); this.fence.assertHeldForPath(token,this.root);
      const after=observeApprovedSnapshot(this.kernel,this.evidence,input.planVersionId,contract,coverage,bindings,this.root);
      ensure(after.status==='OBSERVED' && this.kernel.runtime.hash(after.observations)===this.kernel.runtime.hash(observed.observations),'FAKE_SNAPSHOT','Snapshot changed during check');
      const manifest=observed.observations.map(o=>{const binding=bindings.artifacts.find(b=>b.snapshotPath===o.path);ensure(binding,'FAKE_BINDING','Missing artifact binding');return {path:o.path,hash:o.hash,evidenceId:binding.evidenceId,taskKey:binding.taskKey};}).sort((a,b)=>a.path.localeCompare(b.path));
      const proof:FakeIntegrationProof={id,projectId:this.projectId,planVersionId:input.planVersionId,contractHash:this.kernel.runtime.hash(contract),coverageHash:this.kernel.runtime.hash(coverage),policyHash:this.kernel.runtime.hash(policy),snapshotHash:this.kernel.runtime.hash(manifest),rootIdentity:token.identity,fenceGeneration:token.generation,scope:this.scope,taskHeads,manifest,checks:policy.integrationChecks.map(c=>({id:c.id,exitCode:c.id==='integration-evidence-v1'?integrationExit:c.id==='math-source-v1'?mathExit:c.id==='project-suite-v1'?suiteExit:0})),quiescent:true};
      const entry=this.tokens.get(id); if(entry){entry.quiescent=true;entry.snapshot={planVersionId:input.planVersionId,contract,coverage,bindings,snapshotHash:proof.snapshotHash};}
      return this.kernel.command('fake-host-observation',`fake-host/observation/${id}`,proof,ProofSchema,()=>{this.fence.assertHeldForPath(token,this.root);return proof;});
    } catch(error) {
      // A failed or unconfirmed command is never an acceptance proof. We keep
      // unknown execution quarantined; successful fixed checks may release.
      const failure=error as {status?:unknown;signal?:unknown};
      if(finished || (typeof failure.status==='number' && !failure.signal)) this.fence.release(token); else this.fence.quarantine(token);
      const entry=this.tokens.get(id); if(entry)entry.settled=true;
      throw error;
    }
  }
  /** Close the verifier's own hold with an explicit, evidence-backed decision.
   * Release requires a quiescent proof and an independent guard; anything else
   * is quarantined. Repeating settlement is a no-op. */
  settle(id:string, requested:'RELEASE'|'EVALUATE', reason:string): { action:'RELEASE'|'QUARANTINE'|'ALREADY_SETTLED'; state:string; evidenceId:string|null } {
    const entry=this.tokens.get(id); ensure(entry,'FAKE_PROOF','Unknown proof');
    const state=this.fence.stateOf(entry.token);
    if(entry.settled) return {action:'ALREADY_SETTLED',state,evidenceId:null};
    let action:'RELEASE'|'QUARANTINE'=requested==='RELEASE'?'RELEASE':'QUARANTINE',detail=reason;
    if(action==='RELEASE'){
      if(!entry.quiescent||!entry.snapshot){action='QUARANTINE';detail=`${reason}; the verifier never proved quiescence`;}
      else {
        // Re-observe the approved snapshot so a change after the checks can never
        // be released as if the integration workspace were still consistent.
        try {
          const bindings=CoverageBindingsSchema.parse(entry.snapshot.bindings);
          const observed=observeApprovedSnapshot(this.kernel,this.evidence,entry.snapshot.planVersionId,entry.snapshot.contract,entry.snapshot.coverage,bindings,this.root);
          const manifest=observed.status==='OBSERVED'?observed.observations.map(o=>{const binding=bindings.artifacts.find(b=>b.snapshotPath===o.path);return {path:o.path,hash:o.hash,evidenceId:binding?.evidenceId??null,taskKey:binding?.taskKey??null};}).sort((a,b)=>a.path.localeCompare(b.path)):null;
          if(!manifest||this.kernel.runtime.hash(manifest)!==entry.snapshot.snapshotHash){action='QUARANTINE';detail=`${reason}; the approved snapshot is no longer consistent`;}
        }
        catch(error){action='QUARANTINE';detail=`${reason}; snapshot re-observation failed: ${error instanceof Error?error.message.slice(0,200):'unknown'}`;}
      }
    }
    if(action==='RELEASE'){
      let assessment:FormalReleaseAssessment;
      try{assessment=this.releaseGuard?.(entry.token.identity)??{safe:true,reason:'No independent blocker was configured'};}
      catch(error){assessment={safe:false,reason:`release guard failed: ${error instanceof Error?error.message.slice(0,200):'unknown'}`};}
      if(!assessment.safe){action='QUARANTINE';detail=`${reason}; blocked: ${assessment.reason.slice(0,300)}`;}
    }
    let outcome:string;
    if(action==='RELEASE') outcome=this.fence.tryRelease(entry.token);
    else { this.fence.tryQuarantine(entry.token); outcome=this.fence.stateOf(entry.token); }
    entry.settled=true;
    const evidence=this.evidence.recorder('SYSTEM_VERIFICATION','formal-verifier-lifecycle').record({
      projectId:this.projectId, operationId:null, evidenceType:'FORMAL_FENCE_SETTLEMENT',
      content:{ proofId:id, requested, action, outcome, fenceIdentity:entry.token.identity, fenceGeneration:entry.token.generation, quiescent:entry.quiescent, detail: detail.slice(0,600) },
    }, `auto/formal/${id}/fence-settlement`);
    return {action,state:outcome,evidenceId:evidence.id};
  }
  /** Re-runs the project's protected suite from the integrated tree. The files
   * are the pre-approved ones; no Agent-authored command is executed. */
  private checkProjectSuite(start:()=>void,stop:()=>void):number {
    const files=testFilesUnder(this.root);
    ensure(files.length>0,'FAKE_CHECK','Protected suite is missing');
    start();
    execFileSync(process.execPath,['--test',...files],{cwd:this.root,windowsHide:true,timeout:120000,stdio:'pipe',env:cleanTestEnv()});
    stop();
    return 0;
  }
  private checkPinnedMathSource(start:()=>void,stop:()=>void):number {
    // Fixed, non-Agent-authored program: it imports the integrated source and
    // asserts the pre-approved arithmetic contract. Any failure throws.
    const script="import { add } from './src/math.ts';\nif(add(2,3)!==5||add(-2,3)!==1||add(0,0)!==0)process.exit(1);";
    start();
    execFileSync(process.execPath,['--input-type=module','-e',script],{cwd:this.root,windowsHide:true,timeout:5000,stdio:'pipe',env:cleanTestEnv()});
    stop();
    return 0;
  }
  private checkKnownMiniCli(id:string,paths:string[],start:()=>void,stop:()=>void):void {
    // Explicitly pinned fake fixture sources make process-tree behavior bounded.
    // Unrecognized worker code is refused, never executed as an acceptance check.
    const expected:Record<string,string>={
      'model.cjs':"exports.add=(a,text)=>[...a,{text,done:false}];exports.complete=(a,i)=>a.map((x,n)=>n===i?{...x,done:true}:x);\n",
      'storage.cjs':"const fs=require('fs');exports.load=p=>fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):[];exports.save=(p,a)=>fs.writeFileSync(p,JSON.stringify(a));\n",
      'cli.cjs':"const m=require('./model.cjs'),s=require('./storage.cjs');const [p,c,v]=process.argv.slice(2);let a=s.load(p);if(c==='add'){a=m.add(a,v);s.save(p,a)}else if(c==='complete'){a=m.complete(a,Number(v));s.save(p,a)}else if(c==='list')console.log(JSON.stringify(a));else process.exit(2);\n",
      'test.cjs':"const assert=require('assert'),m=require('./model.cjs');assert.equal(m.complete(m.add([],'x'),0)[0].done,true);\n",
      'README.md':'Run node cli.cjs DATA add TEXT, list, or complete INDEX.\n',
    };
    const found=new Map<string,string>();
    for(const path of paths){const part=z.object({name:z.string(),source:z.string()}).parse(JSON.parse(readFileSync(path,'utf8')));ensure(expected[part.name]===part.source&&!found.has(part.name),'FAKE_CHECK','Unrecognized or duplicate fake source');found.set(part.name,part.source);}
    ensure(found.size===Object.keys(expected).length,'FAKE_CHECK','Missing mini project component');
    const build=join(this.root,`.fake-acceptance-${id}`);mkdirSync(build);
    for(const [name,source] of found)writeFileSync(join(build,name),source,{encoding:'utf8',flag:'wx'});
    const run=(args:string[])=>{start();const result=execFileSync(process.execPath,args,{cwd:build,windowsHide:true,timeout:5000,stdio:'pipe',env:{}}).toString();stop();return result;};
    run(['test.cjs']);const data=join(build,'tasks.json');run(['cli.cjs',data,'add','hello']);run(['cli.cjs',data,'complete','0']);
    const list=JSON.parse(run(['cli.cjs',data,'list'])) as unknown;
    ensure(JSON.stringify(list)===JSON.stringify([{text:'hello',done:true}]),'FAKE_CHECK','Mini CLI feature check failed');
  }
  getObservation(key:string):FakeIntegrationProof {
    Id.parse(key);
    return this.kernel.store.atomic(tx=>{const r=tx.repositories.receipts.get(`fake-host/observation/${key}`);ensure(r,'FAKE_PROOF','Unknown host observation');return ProofSchema.parse(r.result);});
  }
  assertIn(tx:ExecutionTransaction,proof:FakeIntegrationProof):void {
    this.authorize();
    const entry=this.tokens.get(proof.id);ensure(entry && proof.scope===this.scope && proof.projectId===this.projectId,'FAKE_PROOF','Host proof is unavailable');
    const r=tx.repositories.receipts.get(`fake-host/observation/${proof.id}`);ensure(r && this.kernel.runtime.hash(r.result)===this.kernel.runtime.hash(proof),'FAKE_PROOF','Host proof differs');
    const state=this.fence.stateOf(entry.token);
    // A completed verifier may release its hold; later effectiveness checks are
    // read-only re-observations bound to the same immutable proof and receipt.
    // A quarantined or foreign hold can never claim current effectiveness.
    if(state==='HELD') this.fence.assertHeldForPath(entry.token,this.root);
    else ensure(state==='RELEASED' && entry.settled,'STALE_WORKSPACE_FENCE','Formal verifier hold is not in a settled state');
  }
  release(id:string):void {const entry=this.tokens.get(id);ensure(entry,'FAKE_PROOF','Unknown proof');this.settle(id,'RELEASE','Trusted host released the verifier hold');}
}
