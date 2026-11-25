import { assertLiveHost,currentRuntimeProof } from './live-host.js';
import { executionContext,validateUnattended } from './unattended.js';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync,realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { DomainEventSchema } from '../../domain/models.js';
import { SecurityMode, SecurityPolicy, type Assessment, type Finding, type Inventory } from '../../domain/security/models.js';
import { digest } from '../../infrastructure/security/inventory.js';
import { notificationsFor } from '../../infrastructure/persistence/sqlite/wake.js';

interface Binding {mode:z.infer<typeof SecurityMode>;runtime_profile_id:string;policy:SecurityPolicy;health:{proxy:boolean;adapter:boolean;session:boolean;observed_at:string;expires_at:string;scope?:'MODEL_ONLY'|'AGENT_EXECUTION'}}
interface Exception {id:string;project_id:string;finding_id:string;inventory_snapshot_id:string;policy_hash:string;reason:string;owner:string;scope:string;expires_at:string;granted_at:string}
export class SecurityGateBlocked extends Error {
  constructor(readonly projectId:string,readonly boundary:string,readonly reason:string){super(`SECURITY_GATE_BLOCKED:${boundary}:${reason}`);}
}
export class RuntimeSecurity {
  constructor(readonly db:DatabaseSync,readonly now:()=>string=()=>new Date().toISOString()){}
  history<T>(kind:string,projectId:string):T[]{return this.db.prepare('SELECT data FROM runtime_security_records WHERE kind=? AND project_id=? ORDER BY rowid').all(kind,projectId).map(r=>JSON.parse(String(r.data)) as T);}
  private append<T extends {id:string}>(kind:string,projectId:string,value:T){this.db.prepare('INSERT INTO runtime_security_records VALUES(?,?,?,?)').run(value.id,kind,projectId,JSON.stringify(value));}
  private event(type:string,projectId:string,id:string,status:string){
    const now=this.now(),seq=this.db.prepare('SELECT COALESCE(MAX(aggregate_sequence),0)+1 n FROM events WHERE aggregate_id=?').get(projectId)?.n;
    const event=DomainEventSchema.parse({id:randomUUID(),eventType:type,aggregateType:'project',aggregateId:projectId,projectId,runId:null,planVersionId:null,aggregateSequence:seq,
      payload:{kind:'execution',entityId:id,entityType:'runtime-security',status,detail:type},occurredAt:now,recordedAt:now,idempotencyKey:`security/${id}/${type}`,schemaVersion:1,producerId:'agentflow-core',correlationId:id,causationId:null});
    this.db.prepare('INSERT INTO events(id,data) VALUES(?,?)').run(event.id,JSON.stringify(event));
  }
  private atomic<T>(fn:()=>T){this.db.exec('BEGIN IMMEDIATE');try{const v=fn();this.db.exec('COMMIT');notificationsFor(this.db).notify();return v;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  audit(kind:string,projectId:string,value:Record<string,unknown>,type:string,mutation?:()=>void){return this.atomic(()=>{const record={...value,id:randomUUID(),at:this.now()};this.append(kind,projectId,record);mutation?.();this.event(type,projectId,record.id,kind);return record;});}
  binding(projectId:string):Binding|undefined{const r=this.db.prepare('SELECT data FROM runtime_security_bindings WHERE project_id=?').get(projectId);return r?JSON.parse(String(r.data)) as Binding:undefined;}
  configure(projectId:string,profile:string,mode:unknown,policy:unknown){
    const b:Binding={mode:SecurityMode.parse(mode),runtime_profile_id:z.string().min(1).parse(profile),policy:SecurityPolicy.parse(policy),health:{proxy:false,adapter:false,session:false,observed_at:this.now(),expires_at:this.now()}};
    this.atomic(()=>{this.db.prepare('INSERT INTO runtime_security_bindings VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET data=excluded.data').run(projectId,JSON.stringify(b));this.expireIn(projectId,'POLICY_OR_CREDENTIAL_CHANGED');});return b;
  }
  inventory(snapshot:Inventory){return this.atomic(()=>{
    const prior=this.history<Inventory>('inventory',snapshot.project_id).at(-1);
    if(prior?.fingerprint===snapshot.fingerprint)return prior;
    this.append('inventory',snapshot.project_id,snapshot);this.event(prior?'RUNTIME_INVENTORY_CHANGED':'RUNTIME_INVENTORY_CREATED',snapshot.project_id,snapshot.id,'SCOPED_ONLY');
    if(prior)this.expireIn(snapshot.project_id,'CONFIGURATION_DRIFT');return snapshot;
  });}
  private expireIn(projectId:string,reason:string){const id=randomUUID();this.append('invalidation',projectId,{id,at:this.now(),reason});this.event('SECURITY_ASSESSMENT_EXPIRED',projectId,id,reason);}
  invalidate(projectId:string,reason:string){z.enum(['PROVIDER_CHANGED','PLUGIN_ADDED','PROFILE_CHANGED','PROXY_CHANGED','CREDENTIAL_REVOKED','POLICY_CHANGED','CONFIGURATION_DRIFT','PROCESS_ADDED','PROCESS_EXITED','UNKNOWN_PROCESS','PLUGIN_REMOVED','PLUGIN_VERSION_CHANGED','CREDENTIAL_CHANGED','EGRESS_POLICY_CHANGED','RUNTIME_HEALTH_CHANGED']).parse(reason);this.atomic(()=>this.expireIn(projectId,reason));}
  heartbeat(projectId:string,health:{proxy:boolean;adapter:boolean;session:boolean},ttlMs=30000,scope:'MODEL_ONLY'|'AGENT_EXECUTION'='AGENT_EXECUTION'){
    ensure(Number.isInteger(ttlMs)&&ttlMs>0&&ttlMs<=60000,'INVALID_HEALTH_TTL','Bounded health TTL required');
    return this.atomic(()=>{const b=this.binding(projectId);ensure(b,'NO_SECURITY_BINDING','Security binding required');const next={...b,health:{...health,scope,observed_at:this.now(),expires_at:new Date(Date.parse(this.now())+ttlMs).toISOString()}};
      this.db.prepare('UPDATE runtime_security_bindings SET data=? WHERE project_id=?').run(JSON.stringify(next),projectId);
      if((!health.proxy||(scope!=='MODEL_ONLY'&&(!health.adapter||!health.session)))&&(b.health.proxy!==health.proxy||b.health.adapter!==health.adapter||b.health.session!==health.session||!this.history<{reason:string}>('invalidation',projectId).some(i=>i.reason==='RUNTIME_HEALTH_FAILURE')))this.expireIn(projectId,'RUNTIME_HEALTH_FAILURE');return next.health;});
  }
  assess(projectId:string):Assessment{return this.atomic(()=>{
    const b=this.binding(projectId),s=this.history<Inventory>('inventory',projectId).at(-1);ensure(b&&s&&s.runtime_profile_id===b.runtime_profile_id,'MISSING_INVENTORY','Matching inventory and policy required');
    const id=randomUUID(),findings:Finding[]=[];this.event('SECURITY_ASSESSMENT_STARTED',projectId,id,'STARTED');
    const add=(category:string,severity:Finding['severity'],component:string|null=null,destination:string|null=null)=>findings.push({finding_id:randomUUID(),severity,category,affected_component:component,affected_destination:destination,evidence_reference:s.id,description:category,remediation:'Review source evidence; authorize a scoped route or remove the unsafe configuration, then rescan and reassess.',status:'NEW'});
    for(const issue of s.issues)add(issue,'HIGH');
    const completeness=currentRuntimeProof(this.db,projectId);if(completeness){if(completeness.inventory_snapshot_id!==s.id)add('RUNTIME_COMPLETENESS_STALE','HIGH');for(const report of completeness.reports)if(report.required&&report.status!=='VERIFIED'){add(report.name,report.status==='BLOCKED'?'CRITICAL':'HIGH');findings.push(...report.findings);}}
    if(!this.filesUnchanged(s))add('CONFIGURATION_DRIFT','HIGH');
    if(b.policy.scope==='REAL_RUNTIME')add('RUNTIME_COMPLETENESS_UNPROVEN','HIGH');
    if(b.policy.credential_revoked||b.policy.credential_expires_at<=this.now())add('INVALID_CREDENTIAL','CRITICAL');
    if(!b.health.proxy||(b.health.scope!=='MODEL_ONLY'&&(!b.health.adapter||!b.health.session))||b.health.expires_at<=this.now())add('RUNTIME_HEALTH_UNCONFIRMED','HIGH');
    for(const c of s.components){const registration=b.policy.components.find(r=>r.component_name===c.component_name);
      if(!registration||registration.verification_status!=='VERIFIED')add('UNREGISTERED_COMPONENT','HIGH',c.component_id);
      else if(registration.direct_provider||(registration.calls_model&&!registration.through_proxy)||
        (registration.accesses_network&&!registration.declared_network_access.length)||
        (registration.creates_subprocess&&!registration.adapter_id))add('UNCONTROLLED_COMPONENT_CAPABILITY','HIGH',c.component_id);
    }
    for(const d of s.destinations){
      const u=new URL(d.url),proxy=new URL(b.policy.proxy_url),local=u.origin===proxy.origin;
      const rules=b.policy.destinations.filter(r=>r.hostname===u.hostname&&r.port===Number(u.port||(u.protocol==='https:'?443:80))&&r.protocol===u.protocol);
      const allowed=rules.some(r=>r.action==='ALLOW'&&r.verification_status==='VERIFIED'&&r.allowed_projects.includes(projectId)&&b.policy.roles.every(role=>r.allowed_roles.includes(role))&&r.allowed_components.includes(d.provider_id??'runtime'));
      if(rules.some(r=>r.action==='DENY'))add('DENIED_EGRESS','HIGH',null,d.destination_id);
      else if(!allowed)add('UNKNOWN_OR_UNAUTHORIZED_EGRESS','HIGH',null,d.destination_id);
      if(d.provider_id&&!local)add('DIRECT_PROVIDER_ENDPOINT','CRITICAL',null,d.destination_id);
      if(!local&&(u.protocol!=='https:'||!rules.some(r=>r.resolved_addresses.length&&r.dns_expires_at&&r.dns_expires_at>this.now())))add('DNS_OR_TRANSPORT_UNVERIFIED','HIGH',null,d.destination_id);
    }
    // A controlled model runtime must actually expose an inventoried Proxy route.
    if(!s.destinations.some(d=>d.url===new URL(b.policy.proxy_url).origin))add('PROXY_ROUTE_MISSING','HIGH');
    const exemptions=this.history<Exception>('exception',projectId),previous=this.history<Assessment>('assessment',projectId).at(-1);
    const same=(a:Finding,b:Finding)=>a.category===b.category&&a.affected_component===b.affected_component&&a.affected_destination===b.affected_destination;
    for(const old of previous?.findings??[])if(!findings.some(f=>same(f,old))){
      const review={id:randomUUID(),finding_id:old.finding_id,status:'FIXED',actor:'security-assessment',at:this.now(),evidence_reference:s.id};
      this.append('finding-review',projectId,review);this.event('SECURITY_FINDING_RESOLVED',projectId,old.finding_id,'FIXED');
    }
    for(const f of findings){
      const prior=this.history<Assessment>('assessment',projectId).flatMap(a=>a.findings).find(old=>old.category===f.category&&old.affected_component===f.affected_component&&old.affected_destination===f.affected_destination);
      if(this.history<{finding_id:string;status:string}>('finding-review',projectId).some(r=>r.status==='FIXED'&&this.history<Assessment>('assessment',projectId).flatMap(a=>a.findings).some(old=>old.finding_id===r.finding_id&&same(old,f))))f.status='REOPENED';
      if(prior&&f.severity!=='CRITICAL'&&exemptions.some(e=>e.finding_id===prior.finding_id&&e.expires_at>this.now()&&e.scope===s.runtime_profile_id&&e.inventory_snapshot_id===s.id&&e.policy_hash===digest(JSON.stringify(b.policy))))f.status='EXEMPTED';
      this.event('SECURITY_FINDING_CREATED',projectId,f.finding_id,f.severity);
    }
    const active=findings.filter(f=>f.status!=='EXEMPTED');
    const a:Assessment={id,project_id:projectId,runtime_profile_id:b.runtime_profile_id,inventory_snapshot_id:s.id,policy_version:b.policy.version,policy_hash:digest(JSON.stringify(b.policy)),invalidation_id:this.history<{id:string}>('invalidation',projectId).at(-1)?.id??null,exception_ids:exemptions.filter(e=>e.expires_at>this.now()).map(e=>e.id),assessment_status:active.some(f=>f.severity==='CRITICAL')?'BLOCKED':active.length?'UNKNOWN':findings.length?'WARNING':'PASS',findings,assessed_at:this.now(),expires_at:new Date(Date.parse(this.now())+b.policy.ttl_ms).toISOString(),scope:b.policy.scope,os_enforcement:'NOT_VERIFIED'};
    this.append('assessment',projectId,a);this.event('SECURITY_ASSESSMENT_COMPLETED',projectId,id,a.assessment_status);return a;
  });}
  grantException(projectId:string,input:unknown){
    const p=z.strictObject({finding_id:z.uuid(),reason:z.string().min(8).max(1000),owner:z.string().min(1).max(200),scope:z.string().min(1),expires_at:z.iso.datetime()}).parse(input);
    const a=this.history<Assessment>('assessment',projectId).at(-1),f=a?.findings.find(f=>f.finding_id===p.finding_id);
    ensure(f&&f.severity!=='CRITICAL'&&p.scope===a?.runtime_profile_id,'INVALID_EXCEPTION','Scoped noncritical finding required');
    ensure(p.expires_at>this.now()&&Date.parse(p.expires_at)-Date.parse(this.now())<=86400000,'INVALID_EXCEPTION','Exception must expire within 24 hours');
    return this.atomic(()=>{const e={...p,id:randomUUID(),project_id:projectId,inventory_snapshot_id:a!.inventory_snapshot_id,policy_hash:a!.policy_hash,granted_at:this.now()};this.append('exception',projectId,e);this.event('SECURITY_EXCEPTION_GRANTED',projectId,e.id,'GRANTED');this.expireIn(projectId,'EXCEPTION_CHANGED');return e;});
  }
  acknowledgeFinding(projectId:string,findingId:string,actor:string){
    z.uuid().parse(findingId);z.string().min(1).max(200).parse(actor);
    ensure(this.history<Assessment>('assessment',projectId).at(-1)?.findings.some(f=>f.finding_id===findingId),'UNKNOWN_FINDING','Current finding required');
    return this.atomic(()=>{const r={id:randomUUID(),finding_id:findingId,status:'ACKNOWLEDGED',actor,at:this.now()};this.append('finding-review',projectId,r);return r;});
  }
  filesUnchanged(s:Inventory){try{
    if(!s.files.every(f=>realpathSync(f.path)===f.path&&!lstatSync(f.path).isSymbolicLink()&&lstatSync(f.path).size<=1048576&&digest(readFileSync(f.path))===f.hash))return false;
    const paths:string[]=[];let nodes=0;
    const walk=(p:string,depth:number)=>{if(depth>20||++nodes>4096)throw Error();const st=lstatSync(p);if(st.isSymbolicLink()||realpathSync(p)!==p)throw Error();if(st.isDirectory())for(const e of readdirSync(p))walk(resolve(p,e),depth+1);else if(/\.(json|jsonc|ya?ml|toml|env)$/i.test(p)||p.endsWith('.env'))paths.push(p);if(paths.length>512)throw Error();};
    for(const r of s.roots)walk(r,0);const expected=s.files.filter(f=>/\.(json|jsonc|ya?ml|toml|env)$/i.test(f.path)||f.path.endsWith('.env'));return paths.length===expected.length&&paths.every(p=>expected.some(f=>f.path===p));
  }catch{return false;}}
  check(projectId:string,boundary:string,role?:string){
    // A durable operator control (pause/resume/stop) gates every host pause
    // boundary, including unbound hosts. It never relies on process memory.
    if(boundary==='HOST_PAUSE'){
      const control=this.hostControl(projectId);
      if(control&&['PAUSE_REQUESTED','PAUSED','STOP_REQUESTED','STOPPED'].includes(control.action))return {allowed:false,status:control.action,boundary};
    }
    const b=this.binding(projectId);if(!b)return {allowed:true,status:'OBSERVE_UNBOUND',boundary};
    const a=this.history<Assessment>('assessment',projectId).at(-1),s=this.history<Inventory>('inventory',projectId).at(-1);
    const invalid=this.history<{id:string;at:string}>('invalidation',projectId).at(-1);
    let status:string=a?.assessment_status??'UNKNOWN';
    if(a&&(a.expires_at<=this.now()||!s||s.id!==a.inventory_snapshot_id||!this.filesUnchanged(s)||a.policy_hash!==digest(JSON.stringify(b.policy))||(a.invalidation_id!==(invalid?.id??null))))status='EXPIRED';
    if(b.policy.credential_revoked||b.policy.credential_expires_at<=this.now()||!b.health.proxy||(b.health.scope!=='MODEL_ONLY'&&(!b.health.adapter||!b.health.session))||b.health.expires_at<=this.now())status='BLOCKED';
    if(role&&!b.policy.roles.includes(role))status='BLOCKED';
    const expiredWaiver=this.history<Exception>('exception',projectId).some(e=>e.expires_at<=this.now()&&a?.exception_ids.includes(e.id)&&a.findings.some(f=>f.status==='EXEMPTED'));
    if(expiredWaiver)status='EXPIRED';
    return {allowed:b.mode==='OBSERVE'||status==='PASS'||(b.mode==='ENFORCE'&&status==='WARNING'),status,boundary};
  }
  assert(projectId:string,boundary:string,role?:string){const result=this.check(projectId,boundary,role);if(!result.allowed)throw new SecurityGateBlocked(projectId,boundary,result.status);}
  /** Append-only host control state. No new table or second coordinator. */
  hostControl(projectId:string){return this.history<{id:string;action:string;actor:string;detail:string|null;at:string}>('host-control',projectId).at(-1);}
  requestHostControl(projectId:string,action:'HOST_STARTED'|'HOST_RECOVERED'|'PAUSE_REQUESTED'|'RESUMED'|'STOP_REQUESTED'|'STOPPED',actor:string,detail?:string){
    const parsed=z.enum(['HOST_STARTED','HOST_RECOVERED','PAUSE_REQUESTED','RESUMED','STOP_REQUESTED','STOPPED']).parse(action),who=z.string().min(1).max(200).parse(actor);
    return this.audit('host-control',projectId,{action:parsed,actor:who,detail:detail?z.string().max(1000).parse(detail):null},`HOST_CONTROL_${parsed}`) as {id:string;action:string;actor:string;detail:string|null;at:string};
  }
  observeInTransaction(projectId:string,boundary:string,status:string){const id=randomUUID();this.append('gate',projectId,{id,boundary,status,mode:'OBSERVE',at:this.now()});this.event('SECURITY_GATE_OBSERVED',projectId,id,status);}
  recordBlocked(error:SecurityGateBlocked){this.atomic(()=>{const id=randomUUID();this.append('gate',error.projectId,{id,boundary:error.boundary,status:error.reason,at:this.now()});this.event('SECURITY_GATE_BLOCKED',error.projectId,id,error.reason);});}
}

/** Persistence boundary backstop covers every Core instance, including event consumers and scoped kernels. */
export function checkSecurityWrite(db:DatabaseSync,table:string,value:unknown){
  const v=value as Record<string,unknown>,security=new RuntimeSecurity(db);
  let project=typeof v.projectId==='string'?v.projectId:undefined,boundary:string|undefined,role:string|undefined;
  if(table==='runs'&&v.state==='ACTIVE')boundary='PROJECT_START';
  if(table==='plans'&&v.activeVersionId)boundary='PLAN_ACTIVATION';
  if(table==='tasks'&&v.status==='READY')boundary='TASK_READY';
  if(table==='task_attempts'&&v.status==='CREATED'){boundary='ATTEMPT_CREATE';role=String(v.assignedRole);}
  if(table==='agent_sessions'&&['CREATING','RESUMING'].includes(String(v.status)))boundary='AGENT_SESSION_CREATE';
  if(table==='external_operations'&&['PREPARED','DISPATCHING'].includes(String(v.status))){
    if(v.paid||v.operationType==='AGENT_DISPATCH'){boundary=v.operationType==='AGENT_DISPATCH'?'AGENT_DISPATCH':'PAID_OPERATION';
      const row=db.prepare('SELECT data FROM task_attempts WHERE id=?').get(String(v.attemptId));
      if(row){const a=JSON.parse(String(row.data)) as {projectId:string;assignedRole:string};project=a.projectId;role=typeof v.executionRoleId==='string'?v.executionRoleId:a.assignedRole;}
    }
  }
  if(project&&boundary){validateUnattended(db,project);if(executionContext(db,project)?.contract)assertLiveHost(db,project,boundary);security.assert(project,boundary,role);}
  if(project&&boundary){
    const binding=security.binding(project);
    if(binding?.mode==='OBSERVE'){const decision=security.check(project,boundary,role);if(decision.status!=='PASS')security.observeInTransaction(project,boundary,decision.status);}
    if(executionContext(db,project)&&table==='external_operations'&&v.paid&&v.status==='DISPATCHING'){
      if(!db.prepare('SELECT id FROM security_execution_permits WHERE operation_id=? AND consumed_at IS NULL').get(String(v.id)))throw new SecurityGateBlocked(project,boundary,'MODEL_PERMIT_REQUIRED');
    }
    if(binding&&binding.mode!=='OBSERVE'&&table==='external_operations'&&v.paid){
      const authorized=binding.policy.destinations.some(r=>r.action==='ALLOW'&&r.verification_status==='VERIFIED'&&r.destination_type==='MODEL_PROVIDER'&&r.provider_id===v.provider&&r.allowed_components.includes('gateway')&&r.allowed_projects.includes(project!)&&(!role||r.allowed_roles.includes(role)));
      if(!authorized)throw new SecurityGateBlocked(project,boundary,'UNAUTHORIZED_GATEWAY_PROVIDER');
    }
    if(binding&&binding.mode!=='OBSERVE'&&table==='agent_sessions'){
      const row=db.prepare('SELECT data FROM agent_profiles WHERE id=?').get(String(v.profileId));
      const profile=row?JSON.parse(String(row.data)) as {runtimeProfile:string;adapterType:string;agentId:string}:undefined;
      if(!profile||profile.runtimeProfile!==binding.runtime_profile_id||!binding.policy.roles.includes(profile.agentId)||!binding.policy.components.some(c=>c.adapter_id===profile.adapterType&&c.verification_status==='VERIFIED'))throw new SecurityGateBlocked(project,boundary,'UNAUTHORIZED_RUNTIME_PROFILE_OR_ADAPTER');
    }
  }
}
