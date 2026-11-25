import type { DatabaseSync } from 'node:sqlite';
import { runtimeRequirementNames } from '../../domain/security/runtime-completeness.js';
import type { RuntimeCompletenessProof } from '../../domain/security/runtime-completeness.js';
import { ensure } from '../../domain/errors.js';
interface LiveAuthority {hostInstanceId:string;engine:object;verify:(proof:RuntimeCompletenessProof)=>boolean}
const hosts=new WeakMap<DatabaseSync,Map<string,LiveAuthority>>();
/** Host factories register object-backed authorities. No serialized manifest or CLI input can register one. */
export function registerLiveHost(db:DatabaseSync,projectId:string,authority:LiveAuthority){let map=hosts.get(db);if(!map){map=new Map();hosts.set(db,map);}map.set(projectId,authority);return ()=>{if(map?.get(projectId)===authority)map.delete(projectId);};}
export function currentRuntimeProof(db:DatabaseSync,projectId:string):RuntimeCompletenessProof|undefined {const row=db.prepare("SELECT data FROM runtime_security_records WHERE project_id=? AND kind='runtime-completeness' ORDER BY rowid DESC LIMIT 1").get(projectId);return row?JSON.parse(String(row.data)) as RuntimeCompletenessProof:undefined;}
export function assertLiveHost(db:DatabaseSync,projectId:string,boundary:string,proofId?:string){
  const proof=currentRuntimeProof(db,projectId),host=hosts.get(db)?.get(projectId);
  ensure(proof&&host,'HOST_ASSEMBLY_REQUIRED','A current live host assembly is required for unattended execution');
  ensure((!proofId||proof.id===proofId)&&proof.host_instance_id===host.hostInstanceId&&proof.expires_at>new Date().toISOString()&&host.verify(proof),'HOST_ASSEMBLY_STALE','Live host assembly or completeness changed');
  ensure(proof.project_id===projectId&&proof.reports.length===6&&new Set(proof.reports.map(r=>r.name)).size===6&&runtimeRequirementNames.every(name=>proof.reports.some(r=>r.name===name&&r.required&&r.status==='VERIFIED')),'RUNTIME_COMPLETENESS_REQUIRED','Every required completeness condition must be verified');
  ensure(proof.allowed_boundaries==='AGENT_EXECUTION'||!/^AGENT_|SESSION/.test(boundary),'HOST_ASSEMBLY_SCOPE','Model-only host cannot authorize Agent execution');return proof;
}

export function assertHostEngine(db:DatabaseSync,projectId:string,engine:object){ensure(hosts.get(db)?.get(projectId)?.engine===engine,'HOST_WORKER_UNBOUND','Worker must belong to the verified composition root');}
