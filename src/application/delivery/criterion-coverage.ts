import { z } from 'zod';
import { Id, Hash, Text, Key } from '../../domain/models.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import { DeliveryContractSchema } from './contract.js';
import { resolveResultSet } from '../roles/result-sets.js';

export const COVERAGE_MARKER = 'delivery-coverage-sha256:';
// Only stable requirements known before PlanVersion creation are approved.
export const CoverageSchema = z.strictObject({projectId: Id, criteria: z.array(z.strictObject({
  criterion: Text, taskKeys: z.array(Key).min(1), artifacts: z.array(z.strictObject({taskKey:Key,snapshotPath:Text})).min(1), checks: z.array(z.strictObject({taskKey:Key,checkId:Key})).min(1),
})).min(1)});
export const CoverageBindingsSchema = z.strictObject({artifacts:z.array(z.strictObject({taskKey:Key,snapshotPath:Text,evidenceId:Id})), checks:z.array(z.strictObject({taskKey:Key,checkId:Key,evidenceId:Id}))});
export type Coverage = z.infer<typeof CoverageSchema>;

/** Validates plan-approved requirements against current execution records. Runtime
 * bindings are observations only; this does not validate snapshot bytes or accept work. */
export function validateCriterionCoverage(kernel:ExecutionKernel,evidence:EvidenceService,planVersionId:string,contractInput:unknown,coverageInput:unknown,bindingsInput:unknown) {
 Id.parse(planVersionId);
 const contract=DeliveryContractSchema.parse(contractInput), coverage=CoverageSchema.parse(coverageInput), bindings=CoverageBindingsSchema.parse(bindingsInput);
 return kernel.store.atomic(tx=>{
  const v=tx.repositories.versions.get(planVersionId),plan=tx.repositories.plans.get(v.planId),gaps:string[]=[];
  const expected=[...contract.finalAcceptanceCriteria,...contract.integrationRequirements],names=coverage.criteria.map(c=>c.criterion);
  if(contract.projectId!==plan.projectId||coverage.projectId!==plan.projectId)gaps.push('Project mismatch');
  if(plan.activeVersionId!==v.id||v.status!=='APPROVED'||!v.approval||v.approval.contentHash!==v.contentHash||kernel.runtime.hash(v.snapshot)!==v.contentHash)gaps.push('Plan is not current and approved');
  const cm=v.snapshot.requirements.filter(r=>r.startsWith('delivery-contract-sha256:')),bm=v.snapshot.requirements.filter(r=>r.startsWith(COVERAGE_MARKER));
  if(cm.length!==1||cm[0]!=='delivery-contract-sha256:'+kernel.runtime.hash(contract))gaps.push('Contract not bound by approved plan');
  if(bm.length!==1||bm[0]!==COVERAGE_MARKER+kernel.runtime.hash(coverage))gaps.push('Coverage not bound by approved plan');
  if(new Set(expected).size!==expected.length||new Set(names).size!==names.length||expected.length!==names.length||expected.some(c=>!names.includes(c)))gaps.push('Criterion coverage missing, duplicate, or unexpected');
  const tasks=tx.repositories.tasks.list().filter(t=>t.planVersionId===v.id&&t.projectId===plan.projectId),heads=tx.list('execution_heads'),gates=tx.list('execution_gate_results');
  const artifactKey=(x:{taskKey:string;snapshotPath:string})=>JSON.stringify([x.taskKey,x.snapshotPath]), checkKey=(x:{taskKey:string;checkId:string})=>JSON.stringify([x.taskKey,x.checkId]);
  if(new Set(bindings.artifacts.map(artifactKey)).size!==bindings.artifacts.length||new Set(bindings.checks.map(checkKey)).size!==bindings.checks.length)gaps.push('Duplicate runtime binding');
  for(const c of coverage.criteria){
   if(new Set(c.taskKeys).size!==c.taskKeys.length||new Set(c.artifacts.map(artifactKey)).size!==c.artifacts.length||new Set(c.checks.map(checkKey)).size!==c.checks.length)gaps.push(`Duplicate binding for ${c.criterion}`);
   if(c.artifacts.some(x=>!c.taskKeys.includes(x.taskKey))||c.checks.some(x=>!c.taskKeys.includes(x.taskKey)))gaps.push(`Unowned binding for ${c.criterion}`);
   for(const taskKey of c.taskKeys){
    const task=tasks.find(t=>t.spec.key===taskKey),head=task&&heads.find(h=>h.taskId===task.id);
    if(!task||task.status!=='COMPLETED'||!task.acceptanceId||!head){gaps.push(`Task ${taskKey} outside current accepted scope`);continue;}
    try {
     const a=tx.repositories.acceptances.get(task.acceptanceId);
     const attempt=tx.get('task_attempts',head.attemptId),run=tx.repositories.runs.get(task.runId);
     if(attempt.taskId!==task.id||attempt.projectId!==plan.projectId||attempt.planVersionId!==v.id||attempt.executionGeneration!==head.generation||attempt.runEpoch!==run.epoch||run.state!=='ACTIVE')gaps.push(`Task ${taskKey} generation is stale`);
     const ops=tx.list('external_operations').filter(o=>o.attemptId===attempt.id);
     if(ops.some(o=>!['SUCCEEDED','FAILED','CANCELLED'].includes(o.status))||tx.list('budget_reservations').some(r=>ops.some(o=>o.id===r.operationId)&&r.status!=='SETTLED'))gaps.push(`Task ${taskKey} has unresolved operation or cost`);
     const current=resolveResultSet(tx,evidence,attempt.id,x=>kernel.runtime.hash(x));
     if(!current || current.reasons.length>0 || current.snapshotDigest!==a.snapshotDigest || !current.currentQuiescent || (task.spec.reviewerRequired && current.reviewVerdict!=='PASS')) gaps.push(`Task ${taskKey} lacks a valid current result set or required review`);
     if(a.taskId!==task.id||a.specHash!==task.specHash||!gates.some(g=>g.taskId===task.id&&g.attemptId===head.attemptId&&g.acceptanceId===a.id&&g.status==='ACCEPTED'))gaps.push(`Task ${taskKey} lacks current gate`);
     const ars=c.artifacts.filter(x=>x.taskKey===taskKey),checks=c.checks.filter(x=>x.taskKey===taskKey);
     if(!ars.length||!checks.length)gaps.push(`Task ${taskKey} missing artifact or check requirement`);
     for(const requirement of ars){
      const matching=bindings.artifacts.filter(b=>artifactKey(b)===artifactKey(requirement));
      if(matching.length!==1||/(^[\\/]|(^|[\\/])\.\.([\\/]|$)|^[A-Za-z]:)/.test(requirement.snapshotPath)){gaps.push(`Missing or invalid artifact binding for ${taskKey}`);continue;}
      const e=tx.get('evidence_records',matching[0]!.evidenceId),inspected=evidence.inspect(e);
      const source=z.object({runtimeSource:z.object({name:Text,observedHash:Hash,source:z.literal('AUTHORIZED_FILE_READ')})}).safeParse(inspected.content);
      if(!a.artifactEvidenceIds.includes(e.id)||e.taskId!==task.id||e.attemptId!==head.attemptId||e.projectId!==plan.projectId||e.planVersionId!==v.id||e.evidenceType!=='FILE_ARTIFACT'||e.evidenceSource!=='RUNTIME_OBSERVATION'||e.issuer!=='authorized-file-collector'||e.verificationStatus==='FAILED'||!inspected.valid||!source.success||source.data.runtimeSource.name!==requirement.snapshotPath||(current&&!current.selectedEvidenceIds.includes(e.id)))gaps.push(`Invalid artifact ${e.id}`);
     }
     for(const requirement of checks){
      const matching=bindings.checks.filter(b=>checkKey(b)===checkKey(requirement));
      if(matching.length!==1){gaps.push(`Missing check binding for ${taskKey}`);continue;}
      const e=tx.get('evidence_records',matching[0]!.evidenceId),inspection=evidence.inspect(e),body=z.object({checkId:Key,passed:z.literal(true),snapshotDigest:Hash}).safeParse(inspection.content);
      if(e.taskId!==task.id||e.attemptId!==head.attemptId||e.projectId!==plan.projectId||e.planVersionId!==v.id||e.evidenceType!=='TEST_REPORT'||e.evidenceSource!=='SYSTEM_VERIFICATION'||e.issuer!=='fake-test-runner'||e.verificationStatus==='FAILED'||!inspection.valid||!body.success||body.data.checkId!==requirement.checkId||body.data.snapshotDigest!==a.snapshotDigest||!a.checks.some(x=>x.checkId===requirement.checkId&&x.passed&&x.evidenceId===e.id)||(current&&!current.selectedEvidenceIds.includes(e.id)))gaps.push(`Invalid check ${e.id}`);
     }
    }catch{gaps.push(`Unresolvable task or evidence for ${taskKey}`);}
   }
  }
  return {valid:gaps.length===0,gaps,planVersionId:v.id,projectId:plan.projectId,coverageHash:kernel.runtime.hash(coverage)};
 });
}
