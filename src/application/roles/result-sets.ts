import { z } from 'zod';
import { Id, Hash, Text } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import { EvidenceSchema } from '../../domain/execution/models.js';
import { ExecutionKernel } from '../execution/kernel.js';
import { EvidenceService } from '../execution/evidence.js';
import type { InvocationEvidenceLookup } from './execution-evidence.js';

export const ResultSetSchema=z.object({invocation_id:Id,attempt_id:Id,execution_generation:z.number().int(),parent_result_set_id:Id.nullable(),artifact_evidence_ids:z.array(Id).min(1),manifest_evidence_id:Id,test_evidence_ids:z.array(Id),quiescent_evidence_id:Id,snapshot_digest:Hash});
/** Trusted provenance of the Reviewer response; never inferred from model text. */
export const ReviewerSourceSchema=z.enum(['REAL_INDEPENDENT_REVIEWER','LOCAL_DETERMINISTIC_FIXTURE','REVIEWER_UNAVAILABLE','REVIEWER_UNKNOWN']);
export type ReviewerSource=z.infer<typeof ReviewerSourceSchema>;
export type ReviewerClassifier=(input:{provider:string;modelId:string|null;operationId:string})=>ReviewerSource;
export const ReviewSchema=z.object({invocation_id:Id,operation_id:Id,result_set_id:Id,snapshot_digest:Hash,verdict:z.enum(['PASS','REQUEST_CHANGES']),findings:z.array(Text),provider_response_evidence_id:Id,reviewer_source:ReviewerSourceSchema.optional()});
export function resolveResultSet(tx:ExecutionTransaction,evidence:EvidenceService,attemptId:string,hash:(value:unknown)=>string){
 const sets=tx.list('evidence_records').filter(e=>e.attemptId===attemptId&&e.evidenceType==='ROLE_RESULT_SET');
 if(!sets.length)return null;
 const reasons:string[]=[],record=sets.at(-1)!,observed=evidence.inspect(record),parsed=ResultSetSchema.safeParse(observed.content);
 if(record.evidenceSource!=='SYSTEM_VERIFICATION'||record.issuer!=='cross-role-result-set'||!observed.valid||!parsed.success)return {selectedEvidenceIds:[] as string[],snapshotDigest:'0'.repeat(64),reviewVerdict:null,reviewerSource:'REVIEWER_UNKNOWN' as ReviewerSource,currentQuiescent:false,reasons:['Current ResultSet is invalid']};
 const s=parsed.data,a=tx.get('task_attempts',attemptId);
 if(s.attempt_id!==attemptId||s.execution_generation!==a.executionGeneration)reasons.push('ResultSet generation mismatch');
 const ids=[...s.artifact_evidence_ids,s.manifest_evidence_id,...s.test_evidence_ids];
 const quiet=tx.get('evidence_records',s.quiescent_evidence_id),quietInspection=evidence.inspect(quiet),quietBody=z.object({attemptId:Id,quiescent:z.literal(true),operation_id:Id,dispatch_id:Id,session_id:Id,external_session_id:Text}).safeParse(quietInspection.content);
 const currentQuiescent=quietInspection.valid&&quiet.evidenceSource==='SYSTEM_VERIFICATION'&&quiet.issuer==='cross-role-quiescence'&&quiet.evidenceType==='AGENT_EXECUTION_LOG'&&quiet.attemptId===attemptId&&quiet.operationId===record.operationId&&quietBody.success&&quietBody.data.attemptId===attemptId&&quietBody.data.operation_id===record.operationId;
 if(!currentQuiescent)reasons.push('Current ResultSet has no verified quiescence evidence');
 const artifacts=s.artifact_evidence_ids.map(id=>tx.get('evidence_records',id));
 if(hash(artifacts.map(e=>({id:e.id,hash:e.contentHash})).sort((a,b)=>a.id.localeCompare(b.id)))!==s.snapshot_digest)reasons.push('ResultSet snapshot mismatch');
 for(const id of ids){const e=tx.get('evidence_records',id);if(e.attemptId!==attemptId||e.evidenceSource==='AGENT_SELF_REPORT'||!evidence.inspect(e).valid)reasons.push('ResultSet contains invalid evidence');}
 const reviews=tx.list('evidence_records').filter(e=>e.attemptId===attemptId&&e.evidenceType==='REVIEW_REPORT'&&e.issuer==='cross-role-review-parser');
 let verdict:'PASS'|'REQUEST_CHANGES'|null=null,reviewerSource:ReviewerSource='REVIEWER_UNKNOWN';
 for(const review of reviews){const inspected=evidence.inspect(review),r=ReviewSchema.safeParse(inspected.content);if(!r.success||r.data.result_set_id!==record.id)continue;
  if(!inspected.valid||review.evidenceSource!=='SYSTEM_VERIFICATION'||r.data.snapshot_digest!==s.snapshot_digest){reasons.push('Current review is invalid');continue;}
  const claim=tx.repositories.receipts.get(`role-invocation/${r.data.invocation_id}`);const claimContext=z.object({invocation:z.object({context_package_id:Id})}).safeParse(claim?.result);if(!claimContext.success){reasons.push('Review has no invocation context');continue;}const pkg=tx.get('context_package_records',claimContext.data.invocation.context_package_id);if(!pkg.included_context.some(c=>c.source_reference.id===record.id&&c.source_type==='EVIDENCE'&&z.object({evidence:z.object({contentHash:Hash})}).safeParse(c.content).data?.evidence.contentHash===record.contentHash)){reasons.push('Reviewer did not receive current result snapshot');continue;}
  const op=tx.get('external_operations',r.data.operation_id),role=op.roleContractId?tx.get('role_contract_versions',op.roleContractId):null;
  const response=tx.get('evidence_records',r.data.provider_response_evidence_id),wire=evidence.inspect(response);
  if(op.status!=='SUCCEEDED'||op.attemptId!==attemptId||op.invocationId!==r.data.invocation_id||role?.role_type!=='REVIEWER'||response.operationId!==op.id||response.evidenceSource!=='PROVIDER_CONFIRMATION'||response.evidenceType!=='ROLE_MODEL_RESPONSE'||!wire.valid){reasons.push('Review lacks actual Reviewer provider evidence');continue;}
  const body=z.object({text:z.string()}).safeParse(wire.content);let decoded:unknown=null;try{decoded=JSON.parse(body.success?body.data.text:'');}catch{}
  const declared=z.object({verdict:z.enum(['PASS','REQUEST_CHANGES']),findings:z.array(Text),result_set_id:Id,snapshot_digest:Hash}).safeParse(decoded);
  if(!declared.success||declared.data.result_set_id!==record.id||declared.data.snapshot_digest!==s.snapshot_digest||declared.data.verdict!==r.data.verdict||hash(declared.data.findings)!==hash(r.data.findings)){reasons.push('Review differs from actual provider response');continue;}
  verdict=r.data.verdict;reviewerSource=r.data.reviewer_source??'REVIEWER_UNKNOWN';
 }
 return {selectedEvidenceIds:ids,snapshotDigest:s.snapshot_digest,reviewVerdict:verdict,reviewerSource,currentQuiescent,reasons};
}

/** Trusted collector; workers supply neither provenance nor an acceptance verdict. */
export class CrossRoleResultSets {
 constructor(readonly kernel:ExecutionKernel,readonly evidence:EvidenceService,readonly invocations:InvocationEvidenceLookup,private readonly classifyReviewer?:ReviewerClassifier){}
 create(input:{invocation_id:string;project_id:string;artifact_evidence_ids:string[];manifest_evidence_id:string;test_evidence_ids:string[];parent_result_set_id:string|null},key:string){
  const v=this.invocations.get(input.invocation_id,input.project_id),attemptId=v.invocation.scope.attempt_id;ensure(attemptId&&v.operation?.status==='SUCCEEDED','RESULT_SET_OWNER','A completed Builder operation is required');
  ensure(v.session?.status==='CLOSED'&&v.session.externalSessionId&&v.dispatch&&v.dispatch.sessionId===v.session.id&&v.dispatch.binding.operationId===v.operation.id,'RESULT_SET_QUIESCENCE','Current Builder dispatch session must be confirmed closed');
  const quiet=this.evidence.recorder('SYSTEM_VERIFICATION','cross-role-quiescence').record({attemptId,operationId:v.operation.id,evidenceType:'AGENT_EXECUTION_LOG',content:{attemptId,quiescent:true,operation_id:v.operation.id,dispatch_id:v.dispatch.id,session_id:v.session.id,external_session_id:v.session.externalSessionId}},`result-set-quiescence/${input.invocation_id}`);this.evidence.verify(quiet.id);
  const content=this.kernel.store.atomic(tx=>{const a=tx.get('task_attempts',attemptId),role=tx.get('role_contract_versions',v.invocation.role_contract_id);this.kernel.assertActive(tx,a);ensure(role.role_type==='BUILDER'&&a.assignedRole===role.role_id,'RESULT_SET_OWNER','Only the owning Builder may publish outputs');
   if(input.parent_result_set_id){const parent=tx.get('evidence_records',input.parent_result_set_id);ensure(parent.attemptId===attemptId&&this.evidence.inspect(parent).valid,'REPAIR_BOUND','A repair must extend a valid ResultSet of this Attempt');ensure(v.invocation.handoff_id,'REPAIR_BOUND','Only a controlled repair or continuation handoff may publish a follow-up result');const h=tx.get('handoff_contracts',v.invocation.handoff_id);const source=tx.get('role_contract_versions',h.source_role_contract_id);const continuation=h.required_artifacts.some(id=>{try{return tx.get('evidence_records',id).evidenceType==='CONTINUATION_DIRECTIVE';}catch{return false;}});ensure((source.role_type==='PROJECT_MANAGER'||(source.role_type==='PLANNER'&&continuation))&&h.target_role_contract_id===role.id,'REPAIR_BOUND','Repair or continuation must be authorized by PM or a bounded continuation handoff');}
   const artifacts=input.artifact_evidence_ids.map(id=>tx.get('evidence_records',id));ensure(new Set(input.artifact_evidence_ids).size===artifacts.length,'RESULT_SET_DUPLICATE','Duplicate outputs');
   for(const e of artifacts)ensure(e.attemptId===attemptId&&e.operationId===v.operation!.id&&e.evidenceType==='FILE_ARTIFACT'&&e.evidenceSource!=='AGENT_SELF_REPORT'&&this.evidence.inspect(e).valid,'RESULT_SET_ARTIFACT','Invalid current artifact');
   for(const [id,type] of [[input.manifest_evidence_id,'FILE_MANIFEST'],...input.test_evidence_ids.map(id=>[id,'TEST_REPORT'])] as string[][]){const e=tx.get('evidence_records',id!);ensure(e.attemptId===attemptId&&e.evidenceType===type&&e.evidenceSource!=='AGENT_SELF_REPORT'&&this.evidence.inspect(e).valid,'RESULT_SET_EVIDENCE','Invalid current evidence');}
   return ResultSetSchema.parse({...input,attempt_id:attemptId,execution_generation:a.executionGeneration,quiescent_evidence_id:quiet.id,snapshot_digest:this.kernel.runtime.hash(artifacts.map(e=>({id:e.id,hash:e.contentHash})).sort((a,b)=>a.id.localeCompare(b.id)))});
  });
  const record=this.kernel.command('role-result-set',`role-result-set/${attemptId}/${input.parent_result_set_id??'root'}`,content,EvidenceSchema,tx=>{const sets=tx.list('evidence_records').filter(e=>e.attemptId===attemptId&&e.evidenceType==='ROLE_RESULT_SET');ensure((sets.at(-1)?.id??null)===input.parent_result_set_id,'RESULT_SET_PARENT','Concurrent revision changed');const scoped=new EvidenceService(new ExecutionKernel({atomic:fn=>fn(tx)},this.kernel.runtime),this.evidence.files);return scoped.recorder('SYSTEM_VERIFICATION','cross-role-result-set').record({attemptId,operationId:v.operation!.id,evidenceType:'ROLE_RESULT_SET',content},key);});this.evidence.verify(record.id);return record;
 }
 review(input:{invocation_id:string;project_id:string;result_set_id:string;provider_response_evidence_id:string},key:string){
  const v=this.invocations.get(input.invocation_id,input.project_id),attemptId=v.invocation.scope.attempt_id;ensure(attemptId&&v.operation?.status==='SUCCEEDED','REVIEW_OPERATION','Completed Reviewer operation required');
  const content=this.kernel.store.atomic(tx=>{const role=tx.get('role_contract_versions',v.invocation.role_contract_id);ensure(role.role_type==='REVIEWER','REVIEW_ROLE','Only Reviewer results may create review evidence');const intent=tx.repositories.receipts.get(`role-invocation/${input.invocation_id}`);const contextId=z.object({invocation:z.object({context_package_id:Id})}).parse(intent?.result).invocation.context_package_id;const pkg=tx.get('context_package_records',contextId);ensure(pkg.included_context.some(c=>c.source_type==='EVIDENCE'&&c.source_reference.id===input.result_set_id),'REVIEW_CONTEXT','Reviewer did not receive this result set');const set=tx.get('evidence_records',input.result_set_id);ensure(pkg.included_context.some(c=>c.source_reference.id===set.id&&c.source_type==='EVIDENCE'&&z.object({evidence:z.object({contentHash:Hash}),content:z.unknown()}).safeParse(c.content).data?.evidence.contentHash===set.contentHash),'REVIEW_CONTEXT','Review context result hash differs');const parsed=ResultSetSchema.parse(this.evidence.inspect(set).content);ensure(set.attemptId===attemptId&&this.evidence.inspect(set).valid,'REVIEW_SCOPE','Wrong or invalid ResultSet');
   const response=tx.get('evidence_records',input.provider_response_evidence_id),wire=this.evidence.inspect(response);ensure(response.attemptId===attemptId&&response.operationId===v.operation!.id&&response.evidenceSource==='PROVIDER_CONFIRMATION'&&response.evidenceType==='ROLE_MODEL_RESPONSE'&&wire.valid,'REVIEW_PROVIDER','Actual provider response required');
   const body=z.object({invocation_id:Id,operation_id:Id,text:z.string()}).parse(wire.content);ensure(body.invocation_id===input.invocation_id&&body.operation_id===v.operation!.id,'REVIEW_PROVIDER','Provider identity mismatch');const result=z.object({verdict:z.enum(['PASS','REQUEST_CHANGES']),findings:z.array(Text),result_set_id:Id,snapshot_digest:Hash}).parse(JSON.parse(body.text));ensure(result.result_set_id===set.id&&result.snapshot_digest===parsed.snapshot_digest,'REVIEW_TARGET','Provider reviewed another result snapshot');
   const reviewerSource=this.classifyReviewer?.({provider:v.operation!.provider,modelId:v.operation!.modelId,operationId:v.operation!.id})??'REVIEWER_UNKNOWN';
   return ReviewSchema.parse({...input,operation_id:v.operation!.id,...result,reviewer_source:reviewerSource});});
  const record=this.kernel.command('role-review-target',`role-review-target/${input.invocation_id}`,content,EvidenceSchema,tx=>{const scoped=new EvidenceService(new ExecutionKernel({atomic:fn=>fn(tx)},this.kernel.runtime),this.evidence.files);return scoped.recorder('SYSTEM_VERIFICATION','cross-role-review-parser').record({attemptId,operationId:v.operation!.id,evidenceType:'REVIEW_REPORT',content},key);});this.evidence.verify(record.id);return record;
 }
}

