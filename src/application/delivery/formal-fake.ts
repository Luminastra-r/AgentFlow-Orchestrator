import { z } from 'zod';
import { Id, Key, Text } from '../../domain/models.js';
import { DeliveryContractSchema } from './contract.js';
import { CoverageSchema } from './criterion-coverage.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';

/** Internal TEST_ONLY proof adapter, constructed by the trusted fake host.
 * assertIn must check the database-bound fence and all referenced host-owned
 * records within the supplied transaction; this interface does not authenticate
 * arbitrary callers. Never expose the adapter to an Agent or real host. */
/** Trust label bound to the host proof; LOCAL_PROVIDER_TEST is still a controlled test scope, never production. */
export type FormalTrustScope = 'TEST_ONLY_FAKE_HOST' | 'LOCAL_PROVIDER_TEST' | 'FREE_PROVIDER_TEST';
export interface FakeIntegrationProof {
  readonly id: string; readonly projectId: string; readonly planVersionId: string;
  readonly contractHash: string; readonly coverageHash: string; readonly policyHash: string;
  readonly snapshotHash: string; readonly rootIdentity: string; readonly fenceGeneration: number;
  readonly scope: FormalTrustScope;
  readonly taskHeads: readonly {readonly taskId:string; readonly attemptId:string; readonly acceptanceId:string; readonly generation:number}[];
  readonly manifest: readonly {readonly path:string; readonly hash:string; readonly evidenceId:string; readonly taskKey:string}[];
  readonly checks: readonly {readonly id:string; readonly exitCode:number}[];
  readonly quiescent: true;
}
export interface FakeHostProofReader {
  readonly scope: FormalTrustScope;
  getObservation(key: string): FakeIntegrationProof;
  assertIn(tx: ExecutionTransaction, proof: FakeIntegrationProof): void;
}

export const FORMAL_POLICY_MARKER = 'delivery-formal-policy-sha256:';
/** Stable policy only: execution Evidence and generated IDs are never approved retroactively. */
export const FakeFormalPolicySchema = z.strictObject({
  projectId: Id,
  integrationChecks: z.array(z.strictObject({ id: Key, criterion: Text })).min(1),
  deliverables: z.array(z.strictObject({ name: Text, paths: z.array(Text).min(1) })).min(1),
  milestones: z.array(z.strictObject({ key: Key, taskKeys: z.array(Key).min(1), criteria: z.array(z.strictObject({ criterion: Text, coverageCriteria: z.array(Text).min(1) })).min(1) })).min(1),
});

/** Checks only that the full stable specification was approved with the plan.
 * Does not assert that the tests ran, the workspace is safe, or anything passed. */
export function validateFakeFormalPolicy(kernel: ExecutionKernel, planVersionId: string, contractInput: unknown, coverageInput: unknown, policyInput: unknown) {
  Id.parse(planVersionId);
  const contract = DeliveryContractSchema.parse(contractInput), coverage = CoverageSchema.parse(coverageInput), policy = FakeFormalPolicySchema.parse(policyInput);
  return kernel.store.atomic(tx => {
    const v = tx.repositories.versions.get(planVersionId), plan = tx.repositories.plans.get(v.planId), gaps: string[] = [];
    const markers = (prefix: string) => v.snapshot.requirements.filter(r => r.startsWith(prefix));
    const binding = (prefix: string, value: unknown) => { const found = markers(prefix); return found.length === 1 && found[0] === prefix + kernel.runtime.hash(value); };
    if (plan.projectId !== contract.projectId || plan.projectId !== coverage.projectId || plan.projectId !== policy.projectId) gaps.push('Project mismatch');
    if (plan.activeVersionId !== v.id || v.status !== 'APPROVED' || v.approval?.contentHash !== v.contentHash || kernel.runtime.hash(v.snapshot) !== v.contentHash) gaps.push('Plan is not current and approved');
    if (!binding('delivery-contract-sha256:', contract) || !binding('delivery-coverage-sha256:', coverage) || !binding(FORMAL_POLICY_MARKER, policy)) gaps.push('Approved hashes do not bind all policy inputs');
    const checks = policy.integrationChecks;
    const finalChecks = [...contract.integrationRequirements, ...contract.finalAcceptanceCriteria];
    if (new Set(finalChecks).size !== finalChecks.length || new Set(checks.map(c => c.id)).size !== checks.length || new Set(checks.map(c => c.criterion)).size !== checks.length || checks.length !== finalChecks.length || finalChecks.some(c => !checks.some(x => x.criterion === c))) gaps.push('Integration checks do not exactly cover integration and final requirements');
    const names = policy.deliverables.map(d => d.name), expected = contract.requiredDeliverables;
    if (new Set(names).size !== names.length || new Set(expected).size !== expected.length || names.length !== expected.length || expected.some(x => !names.includes(x))) gaps.push('Required deliverables not exactly covered');
    const coveragePaths = new Set(coverage.criteria.flatMap(c => c.artifacts.map(a => a.snapshotPath)));
    if (policy.deliverables.some(d => new Set(d.paths).size !== d.paths.length || d.paths.some(p => !coveragePaths.has(p)))) gaps.push('Deliverable paths missing from approved evidence coverage');
    const ms = v.snapshot.milestones, keys = policy.milestones.map(m => m.key);
    if (new Set(keys).size !== keys.length || keys.length !== ms.length || ms.some(m => !keys.includes(m.key))) gaps.push('Milestone set is not exactly covered');
    for (const m of ms) {
      const p = policy.milestones.find(x => x.key === m.key); if (!p) continue;
      if (new Set(p.taskKeys).size !== p.taskKeys.length || p.taskKeys.length !== m.taskKeys.length || m.taskKeys.some(k => !p.taskKeys.includes(k))) gaps.push(`Milestone ${m.key} task set mismatch`);
      const actual = p.criteria.map(c => c.criterion);
      if (new Set(actual).size !== actual.length || actual.length !== m.criteria.length || m.criteria.some(c => !actual.includes(c))) gaps.push(`Milestone ${m.key} criteria mismatch`);
      for (const criterion of p.criteria) for (const c of criterion.coverageCriteria) if (!coverage.criteria.some(x => x.criterion === c && x.taskKeys.some(k => p.taskKeys.includes(k)))) gaps.push(`Milestone ${m.key} criterion coverage missing`);
    }
    const requiredTasks = new Set(ms.flatMap(m => m.taskKeys));
    for (const task of v.snapshot.tasks) if (!requiredTasks.has(task.key)) gaps.push(`Task ${task.key} has no milestone`);
    for (const task of requiredTasks) if (!coverage.criteria.some(c => c.taskKeys.includes(task))) gaps.push(`Task ${task} has no criterion coverage`);
    const milestoneRequirements = contract.milestoneRequirements;
    if (milestoneRequirements.length !== keys.length || new Set(milestoneRequirements).size !== milestoneRequirements.length || milestoneRequirements.some(k => !keys.includes(k))) gaps.push('Contract milestone requirements mismatch');
    return {valid: gaps.length === 0, gaps, planVersionId: v.id, projectId: plan.projectId, policyHash: kernel.runtime.hash(policy)};
  });
}


import { DomainEventSchema } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { EvidenceService } from '../execution/evidence.js';
import { CoverageBindingsSchema, validateCriterionCoverage } from './criterion-coverage.js';
import { observeApprovedSnapshot } from './snapshot-verification.js';
import { workspaceIdentity } from '../../infrastructure/persistence/sqlite/workspace-fence.js';
import { ReviewSchema, ReviewerSourceSchema } from '../roles/result-sets.js';

const RecordSchema = z.strictObject({id:Id,eventId:Id,projectId:Id,planVersionId:Id,level:z.enum(['INTEGRATION','MILESTONE','PROJECT']),target:Text,status:z.enum(['ACCEPTED','READY_FOR_HUMAN_ACCEPTANCE']),trustScope:z.enum(['TEST_ONLY_FAKE_HOST','LOCAL_PROVIDER_TEST','FREE_PROVIDER_TEST']),proofKey:Text,proofId:Id,contractHash:Text,coverageHash:Text,policyHash:Text,snapshotHash:Text,dependencyKeys:z.array(Text),reviewerSources:z.array(ReviewerSourceSchema).optional(),productionTrust:z.enum(['PRODUCTION_TRUST_READY','PRODUCTION_TRUST_NOT_READY']).optional()});
type RecordValue = z.infer<typeof RecordSchema>;
export interface FakeFormalInput { planVersionId:string; contract:unknown; coverage:unknown; policy:unknown; bindings:unknown; root:string; proofKey:string }
/** Internal TEST_ONLY domain service. The host proof adapter is a trust boundary;
 * historical records do not establish current effectiveness on replay. */
export class FakeFormalAcceptance {
 constructor(private readonly kernel:ExecutionKernel,private readonly evidence:EvidenceService,private readonly host:FakeHostProofReader) {}
 private stateFingerprint(tx:ExecutionTransaction,planVersionId:string):string {
  const version=tx.repositories.versions.get(planVersionId),plan=tx.repositories.plans.get(version.planId),run=tx.repositories.runs.get(plan.runId);
  const tasks=tx.repositories.tasks.list().filter(t=>t.planVersionId===version.id);
  const tables=['task_attempts','execution_heads','execution_gate_results','evidence_records','external_operations','budget_reservations','context_package_records','role_contract_versions'] as const;
  // Include all rows conservatively: unrelated writes may force a retry, but cannot hide a change.
  const records=tables.map(table=>[table,tx.list(table)]);
  const evidence=tx.list('evidence_records').map(e=>({id:e.id,valid:this.evidence.inspect(e).valid}));
  return this.kernel.runtime.hash({version,plan,run,tasks,records,evidence});
 }
 private validate(input:FakeFormalInput) {
  const k=this.kernel,c=DeliveryContractSchema.parse(input.contract),coverage=CoverageSchema.parse(input.coverage),policy=FakeFormalPolicySchema.parse(input.policy),bindings=CoverageBindingsSchema.parse(input.bindings);
  const state=k.store.atomic(tx=>this.stateFingerprint(tx,input.planVersionId));
  const spec=validateFakeFormalPolicy(k,input.planVersionId,c,coverage,policy),facts=validateCriterionCoverage(k,this.evidence,input.planVersionId,c,coverage,bindings),observed=observeApprovedSnapshot(k,this.evidence,input.planVersionId,c,coverage,bindings,input.root),proof=this.host.getObservation(input.proofKey);
  ensure(workspaceIdentity(input.root)===proof.rootIdentity,'FORMAL_ROOT','Snapshot root differs from host workspace');
  ensure(spec.valid&&facts.valid&&observed.status==='OBSERVED','FORMAL_INCOMPLETE','Approved evidence or snapshot missing');
  ensure(proof.scope===this.host.scope&&proof.quiescent===true&&proof.projectId===spec.projectId&&proof.planVersionId===input.planVersionId&&proof.contractHash===k.runtime.hash(c)&&proof.coverageHash===facts.coverageHash&&proof.policyHash===spec.policyHash,'FORMAL_PROOF','Proof scope mismatch');
  const checks=policy.integrationChecks.map(x=>x.id).sort();
  ensure(new Set(proof.checks.map(x=>x.id)).size===proof.checks.length&&k.runtime.hash(proof.checks.map(x=>x.id).sort())===k.runtime.hash(checks)&&proof.checks.every(x=>x.exitCode===0),'FORMAL_CHECK','Approved checks missing or failed');
  const required=bindings.artifacts.map(x=>({taskKey:x.taskKey,path:x.snapshotPath,evidenceId:x.evidenceId})).sort((a,b)=>a.path.localeCompare(b.path));
  const actual=proof.manifest.map(x=>({taskKey:x.taskKey,path:x.path,evidenceId:x.evidenceId})).sort((a,b)=>a.path.localeCompare(b.path));
  ensure(k.runtime.hash(required)===k.runtime.hash(actual)&&proof.manifest.every(x=>observed.observations.some(o=>o.path===x.path&&o.hash===x.hash)),'FORMAL_MANIFEST','Manifest mismatch');
  ensure(proof.snapshotHash===k.runtime.hash([...proof.manifest].sort((a,b)=>a.path.localeCompare(b.path))),'FORMAL_MANIFEST','Snapshot digest mismatch');
  return {proof,contract:c,policy,state};
 }
 private assertIn(tx:ExecutionTransaction,input:FakeFormalInput,proof:FakeIntegrationProof,state:string) {
  const k=this.kernel,v=tx.repositories.versions.get(input.planVersionId),p=tx.repositories.plans.get(v.planId);
  ensure(this.stateFingerprint(tx,input.planVersionId)===state,'FORMAL_STALE','Evidence or execution facts changed during verification');
  ensure(workspaceIdentity(input.root)===proof.rootIdentity,'FORMAL_ROOT','Snapshot root differs from host workspace');
  ensure(p.activeVersionId===v.id&&v.status==='APPROVED'&&v.approval?.contentHash===v.contentHash&&k.runtime.hash(v.snapshot)===v.contentHash&&p.projectId===proof.projectId,'FORMAL_STALE','Plan changed');
  this.host.assertIn(tx,proof);
  const tasks=tx.repositories.tasks.list().filter(t=>t.planVersionId===v.id),heads=tx.list('execution_heads');
  ensure(proof.taskHeads.length===tasks.length&&new Set(proof.taskHeads.map(h=>h.taskId)).size===tasks.length,'FORMAL_TASKS','All approved tasks required');
  for(const t of tasks){const h=proof.taskHeads.find(x=>x.taskId===t.id),head=heads.find(x=>x.taskId===t.id);ensure(h&&t.status==='COMPLETED'&&t.acceptanceId===h.acceptanceId&&head?.attemptId===h.attemptId&&head.generation===h.generation,'FORMAL_STALE','Task changed');}
 }
 private readIn(tx:ExecutionTransaction,key:string):RecordValue{return RecordSchema.parse(tx.repositories.receipts.get(key)?.result);}
 private sameProof(a:RecordValue,p:FakeIntegrationProof,input:FakeFormalInput){return a.proofId===p.id&&a.planVersionId===input.planVersionId&&a.contractHash===p.contractHash&&a.coverageHash===p.coverageHash&&a.policyHash===p.policyHash&&a.snapshotHash===p.snapshotHash;}
 private commit(input:FakeFormalInput,level:RecordValue['level'],target:string,deps:string[],key:string):RecordValue {
  const {proof,policy,state}=this.validate(input),k=this.kernel;
  return k.command('test-only-formal-acceptance',key,{input,level,target,deps,proofId:proof.id},RecordSchema,tx=>{
   this.assertIn(tx,input,proof,state);
   const v=tx.repositories.versions.get(input.planVersionId),plan=tx.repositories.plans.get(v.planId),records=deps.map(d=>this.readIn(tx,d));
   ensure(records.every(r=>this.sameProof(r,proof,input)),'FORMAL_DEPENDENCY','Dependency proof mismatch');
   if(level==='MILESTONE')ensure(policy.milestones.some(m=>m.key===target)&&records.length===1&&records[0]?.level==='INTEGRATION','FORMAL_DEPENDENCY','Integration required');
   if(level==='PROJECT'){
    const integration=records.filter(r=>r.level==='INTEGRATION'),milestones=records.filter(r=>r.level==='MILESTONE');
    ensure(integration.length===1&&milestones.length===policy.milestones.length&&new Set(milestones.map(x=>x.target)).size===milestones.length&&policy.milestones.every(m=>milestones.some(x=>x.target===m.key)),'FORMAL_DEPENDENCY','All milestone acceptances required');
   }
   const id=k.runtime.id(),eventId=k.runtime.id(),now=k.runtime.now();
   // Record the exact reviewer provenance and keep production trust explicitly
   // false while the proof host and/or reviewer are test-scoped.
   const versionTasks=tx.repositories.tasks.list().filter(t=>t.planVersionId===input.planVersionId);
   const reviewerSources=versionTasks.map(t=>{
    const review=tx.list('evidence_records').filter(e=>e.taskId===t.id&&e.evidenceType==='REVIEW_REPORT'&&e.issuer==='cross-role-review-parser').at(-1);
    if(!review)return 'REVIEWER_UNAVAILABLE' as const;
    try{return ReviewSchema.parse(this.evidence.inspect(review).content).reviewer_source??'REVIEWER_UNKNOWN';}catch{return 'REVIEWER_UNKNOWN' as const;}
   });
   const productionTrust='PRODUCTION_TRUST_NOT_READY' as const;
   // Human identity is not authenticated in this phase; conservatively require it.
   const status=level==='PROJECT'?'READY_FOR_HUMAN_ACCEPTANCE' as const:'ACCEPTED' as const;
   const result=RecordSchema.parse({id,eventId,projectId:plan.projectId,planVersionId:v.id,level,target,status,trustScope:proof.scope,proofKey:input.proofKey,proofId:proof.id,contractHash:proof.contractHash,coverageHash:proof.coverageHash,policyHash:proof.policyHash,snapshotHash:proof.snapshotHash,dependencyKeys:deps,reviewerSources,productionTrust});
   tx.repositories.events.append(DomainEventSchema.parse({id:eventId,eventType:'delivery.fake_formal_recorded',aggregateType:'project',aggregateId:plan.projectId,projectId:plan.projectId,runId:plan.runId,planVersionId:v.id,aggregateSequence:tx.repositories.events.nextSequence(plan.projectId),payload:{kind:'execution',entityId:id,entityType:level.toLowerCase(),status,detail:proof.scope},occurredAt:now,recordedAt:now,idempotencyKey:`delivery/fake/${id}`,schemaVersion:1,producerId:'agentflow-core',correlationId:id,causationId:null}));return result;
  });
 }
 integration(input:FakeFormalInput,key:string){return this.commit(input,'INTEGRATION','integration',[],key);}
 milestone(input:FakeFormalInput,milestoneKey:string,integrationKey:string,key:string){return this.commit(input,'MILESTONE',milestoneKey,[integrationKey],key);}
 project(input:FakeFormalInput,integrationKey:string,milestoneKeys:string[],key:string){return this.commit(input,'PROJECT','project',[integrationKey,...milestoneKeys],key);}
 /** Historical record only: callers must use currentEffectiveness separately. */
 history(key:string){return this.kernel.store.atomic(tx=>this.readIn(tx,key));}
 currentEffectiveness(input:FakeFormalInput,key:string):'CURRENT'|'STALE'|'UNKNOWN' {
  try {
   const inactive=this.kernel.store.atomic(tx=>{const v=tx.repositories.versions.get(input.planVersionId);return tx.repositories.plans.get(v.planId).activeVersionId!==v.id;});
   if(inactive)return 'STALE';
   const observation=observeApprovedSnapshot(this.kernel,this.evidence,input.planVersionId,input.contract,input.coverage,input.bindings,input.root);
   if(observation.gaps.some(g=>g.startsWith('Hash mismatch:')))return 'STALE';
   const {proof,state}=this.validate(input);return this.kernel.store.atomic(tx=>{const r=this.readIn(tx,key);if(!this.sameProof(r,proof,input))return 'STALE';this.assertIn(tx,input,proof,state);return 'CURRENT';});
  }catch{return 'UNKNOWN';}
 }
}
