import { assertLiveHost } from './live-host.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { RuntimeSecurity,SecurityGateBlocked } from './runtime-security.js';
import type { Assessment,Inventory } from '../../domain/security/models.js';
import { digest } from '../../infrastructure/security/inventory.js';

export const UnattendedRuntimeContract=z.strictObject({project_id:z.uuid(),runtime_profile_id:z.string().min(1),execution_mode:z.literal('UNATTENDED'),host_assembly_proof_id:z.uuid(),security_mode:z.enum(['STRICT','ENFORCE']),inventory_snapshot_id:z.uuid(),assessment_id:z.uuid(),policy_version:z.string(),model_routing_version:z.string().min(1),credential_mapping_version:z.string().min(1),approved_at:z.iso.datetime(),expires_at:z.iso.datetime(),enforce_authorization:z.strictObject({actor:z.string().min(1),reason:z.string().min(8),project_id:z.uuid(),expires_at:z.iso.datetime()}).optional()});
export type UnattendedRuntimeContract=z.infer<typeof UnattendedRuntimeContract>;
export interface RuntimeExecutionContext {project_id:string;execution_mode:'UNATTENDED';contract:UnattendedRuntimeContract|null;policy_hash:string|null;generation:number}
export function securityGeneration(db:DatabaseSync,projectId:string){return Number(db.prepare("SELECT COUNT(*) n FROM runtime_security_records WHERE project_id=? AND kind='invalidation'").get(projectId)?.n??0);}
export function executionContext(db:DatabaseSync,projectId:string):RuntimeExecutionContext|undefined{const row=db.prepare('SELECT data FROM runtime_execution_contexts WHERE project_id=?').get(projectId);return row?JSON.parse(String(row.data)) as RuntimeExecutionContext:undefined;}
export function validateUnattended(db:DatabaseSync,projectId:string,now=new Date().toISOString(),candidate?:RuntimeExecutionContext){
  const context=candidate??executionContext(db,projectId);if(!context)return;
  const contract=context.contract,security=new RuntimeSecurity(db,()=>now),b=security.binding(projectId),a=security.history<Assessment>('assessment',projectId).at(-1),s=security.history<Inventory>('inventory',projectId).at(-1);
  const reject=(reason:string):never=>{throw new SecurityGateBlocked(projectId,'UNATTENDED',reason);};
  if(!contract||!b||!a||!s)reject('MISSING_RUNTIME_CONTRACT');
  if(!contract||!b||!a||!s)return;
  if(contract.project_id!==projectId||contract.runtime_profile_id!==b.runtime_profile_id||contract.execution_mode!=='UNATTENDED'||contract.approved_at>now||contract.expires_at<=now)reject('INVALID_RUNTIME_CONTRACT');
  if(b.mode==='OBSERVE'||b.mode!==contract.security_mode)reject('UNATTENDED_REQUIRES_STRICT');
  if(b.mode==='ENFORCE'){const authorization=contract.enforce_authorization;if(!authorization||authorization.project_id!==projectId||authorization.expires_at<=now||authorization.expires_at<contract.expires_at)reject('ENFORCE_AUTHORIZATION_REQUIRED');}
  if(a.id!==contract.assessment_id||s.id!==contract.inventory_snapshot_id||contract.policy_version!==b.policy.version||context.policy_hash!==digest(JSON.stringify(b.policy))||context.generation!==securityGeneration(db,projectId)||contract.credential_mapping_version!==b.policy.credential_mapping_hash)reject('STALE_RUNTIME_CONTRACT');
  if(!security.check(projectId,'UNATTENDED_PREFLIGHT').allowed||a.findings.some(f=>f.severity==='CRITICAL'&&f.status!=='FIXED'))reject('UNSAFE_RUNTIME');
  const host=assertLiveHost(db,projectId,'UNATTENDED',contract.host_assembly_proof_id);if(host.inventory_snapshot_id!==s.id||host.policy_hash!==context.policy_hash||host.model_routing_version!==contract.model_routing_version||host.credential_mapping_version!==contract.credential_mapping_version)reject('HOST_ASSEMBLY_SOURCE_MISMATCH');
  if(db.prepare("SELECT o.id FROM external_operations o JOIN task_attempts a ON json_extract(o.data,'$.attemptId')=a.id WHERE json_extract(a.data,'$.projectId')=? AND json_extract(o.data,'$.paid')=1 AND json_extract(o.data,'$.status') IN ('UNKNOWN','RECONCILING','MANUAL_REVIEW') LIMIT 1").get(projectId))reject('UNRESOLVED_PAID_OPERATION');
}
export class UnattendedRuntimeAuthority {
  constructor(readonly security:RuntimeSecurity){}
  require(projectId:string){const db=this.security.db;const old=executionContext(db,projectId);if(old)return old;const context:RuntimeExecutionContext={project_id:projectId,execution_mode:'UNATTENDED',contract:null,policy_hash:null,generation:securityGeneration(db,projectId)};db.prepare('INSERT INTO runtime_execution_contexts VALUES(?,?)').run(projectId,JSON.stringify(context));return context;}
  preflight(input:unknown){const contract=UnattendedRuntimeContract.parse(input),b=this.security.binding(contract.project_id);ensure(b,'MISSING_RUNTIME_BINDING','Explicit runtime binding required');const context:RuntimeExecutionContext={project_id:contract.project_id,execution_mode:'UNATTENDED',contract,policy_hash:digest(JSON.stringify(b.policy)),generation:securityGeneration(this.security.db,contract.project_id)};validateUnattended(this.security.db,contract.project_id,this.security.now(),context);return context;}
  approve(input:unknown){const context=this.preflight(input);this.security.audit('unattended-contract',context.project_id,{contract:context.contract},'UNATTENDED_CONTRACT_APPROVED',()=>{this.security.db.prepare('INSERT INTO runtime_execution_contexts VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET data=excluded.data').run(context.project_id,JSON.stringify(context));});return context;}
}
