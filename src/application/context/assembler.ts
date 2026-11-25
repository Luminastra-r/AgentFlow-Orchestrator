import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { RoleContextPackageSchema,RoleScopeSchema,type RoleScope,type RoleContextPackage,type ContextSourceType } from '../../domain/role-context.js';
import type { Runtime } from '../../ports/unit-of-work.js';
import type { ContextSourceService } from './sources.js';
import type { RolePermissionService } from '../roles/role-service.js';

export interface AssembleContextInput {role_contract_id:string;scope:RoleScope;token_budget:number;required_context_ids:readonly string[];optional_context_ids:readonly string[];required_evidence_ids?:readonly string[];previous_package_id?:string}
export function packageContentHash(runtime:Runtime,p:RoleContextPackage){const {id,package_id,rowVersion,createdAt,updatedAt,content_hash,...body}=p;return runtime.hash(body);}
const sensitivity=['PUBLIC','PROJECT','CONFIDENTIAL','SECRET'];
/** Builds immutable data packages only. No caller text is promoted into an instruction channel. */
export class ContextAssembler {
  constructor(readonly sources:ContextSourceService,readonly permissions:RolePermissionService){}
  get(id:string,scope:RoleScope,options:{historical?:boolean}={}){
    const p=this.sources.kernel.store.atomic(tx=>tx.get('context_package_records',id));
    ensure(p.project_id===scope.project_id&&p.task_id===scope.task_id,'CONTEXT_SCOPE','Package belongs to another project or task');
    ensure(packageContentHash(this.sources.kernel.runtime,p)===p.content_hash,'CONTEXT_HASH','Package changed');
    if(!options.historical)this.validatePackage(p,scope);return structuredClone(p);
  }
  validateCurrent(id:string,scope:RoleScope){return this.get(id,scope);}
  private validatePackage(p:RoleContextPackage,scope:RoleScope){
    RoleScopeSchema.parse(scope);this.sources.assertCurrent(scope);
    ensure(p.plan_version_id===scope.plan_version_id&&p.attempt_id===scope.attempt_id&&p.execution_generation===scope.execution_generation&&p.workspace_alias===scope.workspace_alias,'STALE_CONTEXT','Package plan or execution generation changed');
    ensure(p.required_context_status==='COMPLETE'&&p.estimated_tokens<=p.context_budget,'CONTEXT_INCOMPLETE','Required context is incomplete');
    ensure(p.expires_at>this.sources.kernel.runtime.now(),'CONTEXT_EXPIRED','Package expired');
    const role=this.permissions.contract(p.role_contract_id);ensure(role.content_hash===p.instruction_reference.content_hash&&role.role_version===p.role_version,'ROLE_CONTEXT_CHANGED','Role instructions changed');
    this.permissions.require({role_contract_id:p.role_contract_id,action:'READ_PROJECT_CONTEXT',scope});
    for(const item of p.included_context){const current=this.sources.resolve(item.context_id,scope);ensure(current.valid&&current.reference.content_hash===item.content_hash,'STALE_CONTEXT_SOURCE','Referenced source changed or expired');}
  }
  assemble(input:AssembleContextInput,key:string):RoleContextPackage{
    z.array(z.uuid()).max(256).parse(input.required_context_ids);z.array(z.uuid()).max(256).parse(input.optional_context_ids);z.array(z.uuid()).max(256).parse(input.required_evidence_ids??[]);
    const scope=RoleScopeSchema.parse(input.scope),role=this.permissions.contract(input.role_contract_id),kernel=this.sources.kernel;
    this.sources.assertCurrent(scope);this.permissions.require({role_contract_id:role.id,action:'READ_PROJECT_CONTEXT',scope});
    ensure(Number.isSafeInteger(input.token_budget)&&input.token_budget>0,'CONTEXT_BUDGET','Positive invocation budget required');
    const budget=Math.min(input.token_budget,role.context_policy.max_tokens),metadata=this.sources.list(scope);
    let previous:RoleContextPackage|undefined;
    if(input.previous_package_id){previous=this.get(input.previous_package_id,scope,{historical:true});ensure(previous.role_contract_id===role.id&&previous.role_version===role.role_version&&previous.plan_version_id===scope.plan_version_id&&previous.attempt_id===scope.attempt_id&&previous.execution_generation===scope.execution_generation&&previous.workspace_alias===scope.workspace_alias,'CONTEXT_CACHE_SCOPE','Previous package has different role/plan/generation');}
    const fixed:ContextSourceType[]=['USER_REQUIREMENT','PLAN_VERSION','TASK','SECURITY_POLICY'];
    const requiredTypes=[...new Set([...fixed,...role.context_policy.required_types])];
    const requested=new Map<string,boolean>(),omitted:RoleContextPackage['omitted_context']=[];
    for(const id of input.optional_context_ids)requested.set(id,false);for(const id of input.required_context_ids)requested.set(id,true);
    for(const type of requiredTypes){const matches=metadata.filter(s=>s.source_type===type);if(!matches.length)omitted.push({context_id:null,reason:`MISSING_REQUIRED_${type}`,required:true});for(const source of matches)requested.set(source.id,true);}
    if(role.role_type==='PROJECT_MANAGER'){
      const facts=metadata.filter(s=>['ATTEMPT','OPERATION','INCIDENT'].includes(s.source_type));if(!facts.length)omitted.push({context_id:null,reason:'MISSING_EXECUTION_FACTS',required:true});for(const source of facts)requested.set(source.id,true);
    }
    const evidenceRequired=new Set(input.required_evidence_ids??[]);
    // A revised Builder result supersedes the previous one. Handing both to the
    // Reviewer let it review the older snapshot and return a digest that can no
    // longer be accepted; only the current result set is reviewable.
    const superseded=new Set<string>();
    if(role.role_type==='REVIEWER'&&scope.attempt_id){
      const sets=kernel.store.atomic(tx=>tx.list('evidence_records').filter(r=>r.attemptId===scope.attempt_id&&r.evidenceType==='ROLE_RESULT_SET').map(r=>({id:r.id,at:r.createdAt})).sort((a,b)=>a.at.localeCompare(b.at)));
      for(const set of sets.slice(0,-1))superseded.add(set.id);
    }
    if(role.role_type==='REVIEWER'){
      const evidence=metadata.filter(s=>s.source_type==='EVIDENCE'&&s.trust_level==='SYSTEM_OBSERVED'&&!superseded.has(s.source_reference.id));if(!evidence.length)omitted.push({context_id:null,reason:'MISSING_TRUSTED_EVIDENCE',required:true});for(const source of evidence)requested.set(source.id,true);
    }
    for(const evidenceId of evidenceRequired){const matches=metadata.filter(s=>s.source_type==='EVIDENCE'&&s.source_reference.id===evidenceId);if(!matches.length)omitted.push({context_id:null,reason:`MISSING_REQUIRED_EVIDENCE:${evidenceId}`,required:true});for(const source of matches)requested.set(source.id,true);}
    const included:RoleContextPackage['included_context']=[],delta:RoleContextPackage['delta']={previous_package_id:previous?.id??null,added:[],reused:[],expired:[],excluded:[]};
    let used=Buffer.byteLength(JSON.stringify({instruction_reference:{role_contract_id:role.id,content_hash:role.content_hash},instructions:role,scope}),'utf8')+1024;
    if(used>budget)omitted.push({context_id:null,reason:'ROLE_INSTRUCTIONS_EXCEED_BUDGET',required:true});
    const ordered=[...requested].sort((a,b)=>Number(b[1])-Number(a[1])||a[0].localeCompare(b[0]));
    const allowedTypes=new Set([...fixed,...role.context_policy.required_types,...role.context_policy.optional_types,...(role.role_type==='PROJECT_MANAGER'?['ATTEMPT','OPERATION','INCIDENT']:[]),...(role.role_type==='REVIEWER'?['EVIDENCE']:[])]);
    for(const [id,required] of ordered){
      let resolved:ReturnType<ContextSourceService['resolve']>;
      try{resolved=this.sources.resolve(id,scope);}catch{omitted.push({context_id:id,reason:'SOURCE_SCOPE_OR_MISSING',required});delta.excluded.push(id);continue;}
      const ref=resolved.reference;
      let reason:string|undefined;
      if(!resolved.valid){reason='SOURCE_INVALID_OR_EXPIRED';delta.expired.push(id);}
      else if(!allowedTypes.has(ref.source_type))reason='SOURCE_TYPE_NOT_AUTHORIZED';
      else if(ref.sensitivity_level==='SECRET'||sensitivity.indexOf(ref.sensitivity_level)>sensitivity.indexOf(role.context_policy.sensitivity_ceiling))reason='SENSITIVITY_DENIED';
      else if(['USER_REQUIREMENT','SECURITY_POLICY','APPROVED_ARCHITECTURE'].includes(ref.source_type)&&!['USER_APPROVED','APPROVED'].includes(ref.trust_level))reason='APPROVAL_REQUIRED';
      else if(ref.source_type==='SOURCE_CODE'&&!this.permissions.check({role_contract_id:role.id,action:'READ_SOURCE_CODE',scope,path:ref.source_reference.id}).allowed)reason='SOURCE_CODE_PERMISSION_DENIED';
      else if(ref.source_type==='EVIDENCE'&&superseded.has(ref.source_reference.id)&&!evidenceRequired.has(ref.source_reference.id))reason='SUPERSEDED_RESULT_SET';
      else if(ref.source_type==='EVIDENCE'&&evidenceRequired.has(ref.source_reference.id)&&ref.trust_level!=='SYSTEM_OBSERVED'&&ref.trust_level!=='USER_APPROVED')reason='REQUIRED_EVIDENCE_UNTRUSTED';
      else if(ref.source_type==='EVIDENCE'&&(role.role_type==='REVIEWER'||evidenceRequired.has(ref.source_reference.id))){const record=kernel.store.atomic(tx=>tx.get('evidence_records',ref.source_reference.id));if(record.verificationStatus!=='VERIFIED')reason='REQUIRED_EVIDENCE_UNVERIFIED';}
      if(reason){omitted.push({context_id:id,reason,required});delta.excluded.push(id);continue;}
      const item={context_id:id,context_type:ref.context_type,source_type:ref.source_type,source_reference:ref.source_reference,content_hash:ref.content_hash,trust_level:ref.trust_level,sensitivity_level:ref.sensitivity_level,instruction_authority:'DATA_ONLY' as const,content:resolved.content,required};
      if(!required&&included.some(other=>other.content_hash===item.content_hash&&other.source_type===item.source_type&&other.trust_level===item.trust_level)){omitted.push({context_id:id,reason:'DUPLICATE_CONTENT',required});delta.excluded.push(id);continue;}
      const cost=Buffer.byteLength(JSON.stringify(item),'utf8')+128;
      if(used+cost>budget){omitted.push({context_id:id,reason:required?'REQUIRED_CONTEXT_OVER_BUDGET':'OPTIONAL_CONTEXT_OVER_BUDGET',required});delta.excluded.push(id);continue;}
      used+=cost;included.push(item);if(previous?.included_context.some(p=>p.context_id===id&&p.content_hash===item.content_hash))delta.reused.push(id);else delta.added.push(id);
    }
    for(const prior of previous?.included_context??[])if(!requested.has(prior.context_id))delta.excluded.push(prior.context_id);
    const now=kernel.runtime.now(),id=kernel.runtime.id(),expires=[new Date(Date.parse(now)+300000).toISOString(),...metadata.filter(s=>included.some(i=>i.context_id===s.id)).flatMap(s=>s.expires_at?[s.expires_at]:[])].sort()[0]!;
    const draft={id,package_id:id,rowVersion:1,createdAt:now,updatedAt:now,project_id:scope.project_id,workspace_alias:scope.workspace_alias,role_id:role.role_id,role_version:role.role_version,role_contract_id:role.id,task_id:scope.task_id,attempt_id:scope.attempt_id,plan_version_id:scope.plan_version_id,execution_generation:scope.execution_generation,instruction_reference:{role_contract_id:role.id,content_hash:role.content_hash},included_context:included,omitted_context:omitted,required_context_status:omitted.some(o=>o.required)?'CONTEXT_INCOMPLETE' as const:'COMPLETE' as const,content_hash:'0'.repeat(64),estimated_tokens:used,estimate_status:'UTF8_BYTES_UPPER_BOUND' as const,context_budget:budget,delta,expires_at:expires};
    const measure=()=>Buffer.byteLength(JSON.stringify(draft),'utf8')+Buffer.byteLength(JSON.stringify(role),'utf8')+256;
    while(measure()>budget){const index=draft.included_context.findLastIndex(item=>!item.required);if(index<0)break;const [item]=draft.included_context.splice(index,1);draft.omitted_context.push({context_id:item!.context_id,reason:'SERIALIZATION_OVER_BUDGET',required:false});draft.delta.added=draft.delta.added.filter(id=>id!==item!.context_id);draft.delta.reused=draft.delta.reused.filter(id=>id!==item!.context_id);draft.delta.excluded.push(item!.context_id);}
    draft.estimated_tokens=measure();if(draft.estimated_tokens>budget){draft.required_context_status='CONTEXT_INCOMPLETE';draft.omitted_context.push({context_id:null,reason:'SERIALIZATION_OVER_BUDGET',required:true});draft.estimated_tokens=measure();}
    const p=RoleContextPackageSchema.parse({...draft,content_hash:packageContentHash(kernel.runtime,draft)});
    return kernel.command('context-package',key,input,RoleContextPackageSchema,tx=>{tx.insert('context_package_records',p);return p;});
  }
}
