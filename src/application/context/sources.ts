import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { RoleScopeSchema,ContextSourceConfigSchema,ContextSourceSchema,type RoleScope,type ContextSourceConfig,type ContextSourceReference } from '../../domain/role-context.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import { EvidenceService,redactEvidenceData } from '../execution/evidence.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';

const approved=new Set(['USER_REQUIREMENT','APPROVED_ARCHITECTURE','SECURITY_POLICY']);
type Resolved={reference:ContextSourceReference;content:z.core.util.JSONType;valid:boolean;reasons:string[];historical:boolean};
/** Local trusted application service. Resolved source text is always data, never an instruction. */
export class ContextSourceService {
  constructor(readonly kernel:ExecutionKernel,readonly evidence:EvidenceService){}
  assertCurrent(input:RoleScope){const scope=RoleScopeSchema.parse(input);this.kernel.store.atomic(tx=>this.current(tx,scope));}
  private current(tx:ExecutionTransaction,s:RoleScope){
    tx.repositories.projects.get(s.project_id);const v=tx.repositories.versions.get(s.plan_version_id),p=tx.repositories.plans.get(v.planId),t=tx.repositories.tasks.get(s.task_id);
    ensure(p.projectId===s.project_id&&t.projectId===s.project_id&&t.planVersionId===v.id&&t.planId===p.id,'CONTEXT_SCOPE','Project/Plan/Task ownership mismatch');
    ensure(v.status==='APPROVED'&&v.approval?.contentHash===v.contentHash&&this.kernel.runtime.hash(v.snapshot)===v.contentHash&&p.activeVersionId===v.id,'STALE_CONTEXT','Approved active PlanVersion required');
    const head=tx.list('execution_heads').find(h=>h.taskId===t.id);
    if(s.attempt_id){const a=tx.get('task_attempts',s.attempt_id);ensure(a.projectId===s.project_id&&a.taskId===t.id&&a.planVersionId===v.id&&a.executionGeneration===s.execution_generation,'CONTEXT_SCOPE','Attempt/generation mismatch');this.kernel.assertActive(tx,a);ensure(!['INTERRUPTED','FAILED','CANCELLED'].includes(a.status),'STALE_CONTEXT','Attempt is no longer executable');}
    else ensure(!head&&s.execution_generation===0,'STALE_CONTEXT','Existing execution head cannot be bypassed with null Attempt');
  }
  private source(tx:ExecutionTransaction,c:ContextSourceConfig){
    tx.repositories.projects.get(c.project_id);
    if(c.plan_version_id){const v=tx.repositories.versions.get(c.plan_version_id);ensure(tx.repositories.plans.get(v.planId).projectId===c.project_id,'CONTEXT_OWNER','Plan owner mismatch');}
    if(c.task_id){const t=tx.repositories.tasks.get(c.task_id);ensure(t.projectId===c.project_id&&t.planVersionId===c.plan_version_id,'CONTEXT_OWNER','Task owner mismatch');}
    if(c.attempt_id){const a=tx.get('task_attempts',c.attempt_id);ensure(a.projectId===c.project_id&&a.taskId===c.task_id&&a.planVersionId===c.plan_version_id&&a.executionGeneration===c.execution_generation,'CONTEXT_OWNER','Attempt owner mismatch');}
    const ref=c.source_reference;let content:unknown,trust:ContextSourceReference['trust_level']='UNTRUSTED',version=c.source_version;
    const expected:Partial<Record<ContextSourceConfig['source_type'],string>>={PLAN_VERSION:'plan_versions',TASK:'tasks',ATTEMPT:'task_attempts',OPERATION:'external_operations',EVIDENCE:'evidence_records',INCIDENT:'incident_contexts',EVENT:'events',BUDGET:'budget_accounts'};
    ensure(!expected[c.source_type]||expected[c.source_type]===ref.table,'CONTEXT_SOURCE_TYPE','Source kind must match actual record type');
    if(ref.table==='AUTHORED'){
      ensure(c.authored_content!==null&&!expected[c.source_type],'CONTEXT_CONTENT','Authored content required for authored document');content=c.authored_content;
      trust=approved.has(c.source_type)?'USER_APPROVED':c.source_type==='AGENT_SUMMARY'?'AGENT_REPORTED':'UNTRUSTED';
    }else{
      ensure(c.authored_content===null&&!approved.has(c.source_type)&&!!expected[c.source_type],'CONTEXT_CONTENT','Existing records must not be replaced by authored text');
      const row=ref.table==='projects'?tx.repositories.projects.get(ref.id):ref.table==='plan_versions'?tx.repositories.versions.get(ref.id):ref.table==='tasks'?tx.repositories.tasks.get(ref.id):ref.table==='events'?tx.repositories.events.list().find(e=>e.id===ref.id):tx.get(ref.table,ref.id);
      ensure(row,'CONTEXT_SOURCE_MISSING','Source record unavailable');version='rowVersion' in row?String(row.rowVersion):String(row.recordedAt);content=row;trust='SYSTEM_OBSERVED';
      if(ref.table==='plan_versions'){const v=tx.repositories.versions.get(ref.id);ensure(v.id===c.plan_version_id&&tx.repositories.plans.get(v.planId).projectId===c.project_id,'CONTEXT_OWNER','Plan source mismatch');trust=v.status==='APPROVED'&&v.approval?.contentHash===v.contentHash?'APPROVED':'UNTRUSTED';}
      else if(ref.table==='tasks'){const t=tx.repositories.tasks.get(ref.id);ensure(t.id===c.task_id&&t.projectId===c.project_id&&t.planVersionId===c.plan_version_id,'CONTEXT_OWNER','Task source mismatch');}
      else if(ref.table==='events'){const e=tx.repositories.events.list().find(e=>e.id===ref.id)!;ensure(e.projectId===c.project_id&&e.planVersionId===c.plan_version_id,'CONTEXT_OWNER','Event source mismatch');ensure(c.task_id===null||e.aggregateId===c.task_id||e.payload.kind==='execution'&&e.correlationId===c.attempt_id,'CONTEXT_OWNER','Event task scope mismatch');}
      else if(ref.table==='budget_accounts'){const b=tx.get('budget_accounts',ref.id);ensure(b.projectId===c.project_id,'CONTEXT_OWNER','Budget source mismatch');if(b.scope==='TASK')ensure(b.scopeId===c.task_id,'CONTEXT_OWNER','Budget Task mismatch');if(b.scope==='ATTEMPT')ensure(b.scopeId===c.attempt_id,'CONTEXT_OWNER','Budget Attempt mismatch');if(b.scope==='PLAN_VERSION')ensure(b.scopeId===c.plan_version_id,'CONTEXT_OWNER','Budget Plan mismatch');}
      else {
        const operation=ref.table==='external_operations'?tx.get('external_operations',ref.id):undefined,evidenceRow=ref.table==='evidence_records'?tx.get('evidence_records',ref.id):undefined;
        const ownerAttemptId=ref.table==='task_attempts'?ref.id:operation?.attemptId??evidenceRow?.attemptId;
        const owner=ownerAttemptId?tx.get('task_attempts',ownerAttemptId):ref.table==='incident_contexts'?tx.get('task_attempts',tx.get('incident_contexts',ref.id).attemptId):undefined;
        ensure(owner&&owner.projectId===c.project_id&&owner.planVersionId===c.plan_version_id&&owner.taskId===c.task_id&&owner.id===c.attempt_id&&owner.executionGeneration===c.execution_generation,'CONTEXT_OWNER','Source execution owner mismatch');
        if(ref.table==='evidence_records'){const e=tx.get('evidence_records',ref.id);this.evidence.assertOwnership(tx,e);const checked=this.evidence.inspect(e);ensure(checked.valid,'CONTEXT_EVIDENCE_INVALID',checked.reason);content={evidence:e,content:checked.content};trust=e.evidenceSource==='AGENT_SELF_REPORT'?'AGENT_REPORTED':e.evidenceSource==='HUMAN_CONFIRMATION'?'USER_APPROVED':'SYSTEM_OBSERVED';}
      }
    }
    const safe=redactEvidenceData(content);ensure(Buffer.byteLength(JSON.stringify(safe),'utf8')<=1048576,'CONTEXT_LIMIT','Source content exceeds bounded size');return {content:safe,trust,version};
  }
  private identity(c:ContextSourceConfig){return this.kernel.runtime.hash({project_id:c.project_id,plan_version_id:c.plan_version_id,task_id:c.task_id,attempt_id:c.attempt_id,execution_generation:c.execution_generation,context_type:c.context_type,source_type:c.source_type,source_reference:c.source_reference});}
  register(input:ContextSourceConfig,key:string){const c=ContextSourceConfigSchema.parse(input);ensure(!approved.has(c.source_type),'CONTEXT_APPROVAL_REQUIRED','Approved source needs trusted local publication');return this.record(c,key);}
  /** Expose only to the trusted local administration boundary, never to Agent tools. */
  publishApproved(input:ContextSourceConfig,key:string){const c=ContextSourceConfigSchema.parse(input);ensure(approved.has(c.source_type)&&c.source_reference.table==='AUTHORED','CONTEXT_APPROVAL_REQUIRED','Only explicit authored approved documents');return this.record(c,key);}
  private record(c:ContextSourceConfig,key:string){
    const safe={...c,authored_content:c.authored_content===null?null:redactEvidenceData(c.authored_content)};
    return this.kernel.command('context-source',key,safe,ContextSourceSchema,tx=>{
      const value=this.source(tx,safe),meta=this.kernel.meta();const conflict=tx.list('context_source_references').find(old=>this.identity(old)===this.identity(safe)&&old.source_version===value.version&&old.content_hash!==this.kernel.runtime.hash(value.content));ensure(!conflict,'SOURCE_CONFLICT','Same source identity and version has conflicting content');const result=ContextSourceSchema.parse({...safe,...meta,context_id:meta.id,content_hash:this.kernel.runtime.hash(value.content),source_version:value.version,verification_status:'VERIFIED',trust_level:value.trust,instruction_authority:'DATA_ONLY'});tx.insert('context_source_references',result);return result;
    });
  }
  private visible(c:ContextSourceReference,s:RoleScope){return c.project_id===s.project_id&&(c.plan_version_id===null||c.plan_version_id===s.plan_version_id)&&(c.task_id===null||c.task_id===s.task_id)&&(c.attempt_id===null||c.attempt_id===s.attempt_id)&&(c.execution_generation===null||c.execution_generation===s.execution_generation);}
  list(input:RoleScope){const s=RoleScopeSchema.parse(input);return this.kernel.store.atomic(tx=>{this.current(tx,s);const latest=new Map<string,ContextSourceReference>();for(const c of tx.list('context_source_references').filter(c=>this.visible(c,s)))latest.set(this.identity(c),c);return [...latest.values()].map(c=>({...c,authored_content:null}));});}
  resolve(id:string,input:RoleScope,options:{historical?:boolean}={}):Resolved {
    const s=RoleScopeSchema.parse(input);return this.kernel.store.atomic(tx=>{
      const reference=tx.get('context_source_references',id);ensure(this.visible(reference,s),'CONTEXT_SCOPE','Source does not belong to requested scope');const reasons:string[]=[];let content:z.core.util.JSONType=null;
      try{ensure(this.visible(reference,s),'CONTEXT_SCOPE','Source does not belong to requested scope');if(!options.historical){this.current(tx,s);const latest=tx.list('context_source_references').filter(c=>this.identity(c)===this.identity(reference)).at(-1);ensure(latest?.id===reference.id,'STALE_CONTEXT_SOURCE','Context source superseded by a newer publication');}ensure(reference.verification_status!=='REVOKED','CONTEXT_REVOKED','Source revoked');ensure(!reference.expires_at||reference.expires_at>this.kernel.runtime.now(),'CONTEXT_EXPIRED','Source expired');const value=this.source(tx,reference);ensure(this.kernel.runtime.hash(value.content)===reference.content_hash&&value.version===reference.source_version,'CONTEXT_HASH','Source changed');content=value.content;}catch(e){reasons.push(e instanceof Error?e.message:'Context source invalid');}
      return {reference:{...reference,authored_content:null},content,valid:reasons.length===0,reasons,historical:options.historical===true};
    });
  }
}
