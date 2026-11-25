import { markHealthControlConsumer } from '../security/health-control-authority.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import type { EventConsumer } from '../events/consumer.js';
import type { EventEngine } from '../events/engine.js';
import { defaultRetry } from '../../domain/event/engine.js';
import { ensure } from '../../domain/errors.js';

export type HealthStatus='HEALTHY'|'DEGRADED'|'UNAVAILABLE'|'UNKNOWN'|'EXPIRED';
export interface HealthProbe {component_id:string;check_type:'PROXY'|'GATEWAY'|'ADAPTER'|'SESSION'|'PROCESS'|'ASSESSMENT'|'BUDGET'|'DRIFT';probe:(signal:AbortSignal)=>Promise<HealthStatus>}
export interface HealthObservation {id:string;health_check_id:string;component_id:string;check_type:string;observed_status:HealthStatus;observed_at:string;expires_at:string;latency:number;evidence_reference:string;error_category:string|null}
interface MonitorJob {id:string;project_id:string;status:'PENDING'|'RUNNING'|'COMPLETED'|'EXHAUSTED';attempts:number;token:number;lease_expires_at:string|null;observations:HealthObservation[];completed_at:string|null;next_due_at:string|null}
export class RuntimeHealthMonitor {
  private inFlight=0;
  private scope:string|undefined;
  bindProject(projectId:string){ensure(!this.scope||this.scope===projectId,'MONITOR_SCOPE','A monitor owns exactly one project');this.scope=projectId;}
  constructor(readonly security:RuntimeSecurity,readonly engine:EventEngine,readonly probes:readonly HealthProbe[],readonly intervalMs=10000,readonly timeoutMs=1000,readonly concurrency=4,readonly executionScope:'MODEL_ONLY'|'AGENT_EXECUTION'='AGENT_EXECUTION'){ensure(intervalMs>=10&&intervalMs<=30000&&timeoutMs>0&&timeoutMs<=5000&&concurrency>0&&concurrency<=16&&probes.length<=64,'INVALID_MONITOR_LIMIT','Bounded monitor limits required');}
  consumer():EventConsumer{return markHealthControlConsumer({spec:{name:'runtime-health-trigger',version:'1',eventTypes:['timer.scheduled_check'],ordered:true,retry:defaultRetry},handle:(event,ctx)=>{
    if(event.projectId!==this.scope||event.payload.kind!=='timer'||typeof event.payload.body!=='object'||event.payload.body===null||Array.isArray(event.payload.body)||event.payload.body.monitor!=='runtime-health')return {outcome:'NOOP',detail:'Other scheduled check'};
    const job:MonitorJob={id:event.id,project_id:event.projectId,status:'PENDING',attempts:0,token:0,lease_expires_at:null,observations:[],completed_at:null,next_due_at:null};
    this.security.db.prepare('INSERT OR IGNORE INTO runtime_monitor_jobs VALUES(?,?,?)').run(job.id,job.project_id,JSON.stringify(job));ctx.core.runtimeHealthWorkQueued(job.project_id,job.id,ctx.key('health-work'));return {outcome:'APPLIED',detail:'Durable health work queued; no I/O inside Inbox transaction'};
  }});}
  plan(){return {targets:this.probes.map(p=>({component_id:p.component_id,check_type:p.check_type})),interval_ms:this.intervalMs,timeout_ms:this.timeoutMs,concurrency:this.concurrency,model_calls:0};}
  schedule(projectId:string,dueAt=this.security.now(),key='initial'){this.bindProject(projectId);return this.engine.createTimer({projectId,runId:null,planVersionId:null,aggregateType:'project',aggregateId:projectId,timerType:'scheduled_check',dueAt,payload:{monitor:'runtime-health'},dedupeKey:`runtime-health/${projectId}/${key}`,retry:{...defaultRetry,maxAttempts:3}});}
  private jobs():MonitorJob[]{return this.security.db.prepare('SELECT data FROM runtime_monitor_jobs WHERE project_id=? ORDER BY rowid').all(this.scope??'').map(r=>JSON.parse(String(r.data)) as MonitorJob);}
  private put(job:MonitorJob){this.security.db.prepare('UPDATE runtime_monitor_jobs SET data=? WHERE id=?').run(JSON.stringify(job),job.id);}
  async runPending(){
    const now=this.security.now();const candidate=this.jobs().find(j=>j.status==='PENDING'||j.status==='RUNNING'&&j.lease_expires_at!==null&&j.lease_expires_at<=now);if(!candidate)return false;
    let job:MonitorJob;this.security.db.exec('BEGIN IMMEDIATE');try{const live=this.jobs().find(j=>j.id===candidate.id)!;if(live.status==='RUNNING'&&live.lease_expires_at!>this.security.now()){this.security.db.exec('COMMIT');return false;}job={...live,status:live.attempts>=3?'EXHAUSTED':'RUNNING',attempts:live.attempts+1,token:live.token+1,lease_expires_at:new Date(Date.parse(now)+this.timeoutMs*Math.ceil(this.probes.length/this.concurrency)+5000).toISOString()};this.put(job);this.security.db.exec('COMMIT');}catch(e){this.security.db.exec('ROLLBACK');throw e;}
    if(job.status==='EXHAUSTED'){this.security.invalidate(job.project_id,'RUNTIME_HEALTH_CHANGED');return false;}
    this.security.audit('health-start',job.project_id,{job_id:job.id,token:job.token},'RUNTIME_HEALTH_CHECK_STARTED');
    const observations:HealthObservation[]=new Array(this.probes.length);let next=0;
    const runner=async()=>{while(next<this.probes.length){const index=next++,probe=this.probes[index]!,start=performance.now(),controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined,status:HealthStatus='UNKNOWN',error:string|null=null;
      try{if(this.inFlight>=this.concurrency)throw Error('PROBE_CAPACITY');this.inFlight++;const running=Promise.resolve().then(()=>probe.probe(controller.signal)).finally(()=>{this.inFlight--;});status=await Promise.race([running,new Promise<HealthStatus>(resolve=>{timer=setTimeout(()=>{controller.abort();error='PROBE_TIMEOUT';resolve('UNAVAILABLE');},this.timeoutMs);})]);z.enum(['HEALTHY','DEGRADED','UNAVAILABLE','UNKNOWN','EXPIRED']).parse(status);}catch{status='UNAVAILABLE';error='PROBE_FAILURE';}finally{if(timer)clearTimeout(timer);}
      const observed=this.security.now(),id=randomUUID();observations[index]={id,health_check_id:id,component_id:probe.component_id,check_type:probe.check_type,observed_status:status,observed_at:observed,expires_at:new Date(Date.parse(observed)+Math.min(60000,this.intervalMs*2)).toISOString(),latency:Math.round(performance.now()-start),evidence_reference:job.id,error_category:error};
    }};await Promise.all(Array.from({length:Math.min(this.concurrency,this.probes.length)},runner));
    const previous=this.security.history<{observations:HealthObservation[]}>('health',job.project_id).at(-1);
    const fresh=this.jobs().find(j=>j.id===job.id);if(fresh?.token!==job.token||fresh.status!=='RUNNING'||fresh.lease_expires_at!<=this.security.now())return false;
    const completed=this.security.now(),nextDue=new Date(Date.parse(completed)+this.intervalMs).toISOString();
    this.security.audit('health',job.project_id,{job_id:job.id,observations},'RUNTIME_HEALTH_CHECK_COMPLETED',()=>{this.put({...job,status:'COMPLETED',observations,completed_at:completed,next_due_at:nextDue,lease_expires_at:null});});
    for(const o of observations){const before=previous?.observations.find(p=>p.component_id===o.component_id&&p.check_type===o.check_type);if(before?.observed_status!==o.observed_status)this.security.audit('health-transition',job.project_id,{component_id:o.component_id,status:o.observed_status},o.observed_status==='HEALTHY'?'RUNTIME_COMPONENT_RECOVERED':o.observed_status==='UNAVAILABLE'?'RUNTIME_COMPONENT_UNAVAILABLE':o.observed_status==='EXPIRED'?'RUNTIME_HEALTH_EXPIRED':'RUNTIME_COMPONENT_DEGRADED');}
    const healthy=(type:string)=>{const items=observations.filter(o=>o.check_type===type);return items.length>0&&items.every(o=>o.observed_status==='HEALTHY');};
    this.security.heartbeat(job.project_id,{proxy:healthy('PROXY')&&healthy('GATEWAY'),adapter:healthy('ADAPTER'),session:healthy('SESSION')},Math.min(60000,this.intervalMs*2),this.executionScope);
    this.schedule(job.project_id,nextDue,job.id);return true;
  }
  recover(){if(this.scope){const latest=this.security.history<{job_id:string;observations:HealthObservation[]}>('health',this.scope).at(-1);if(latest&&latest.observations.some(o=>o.expires_at<=this.security.now())&&!this.security.history<{job_id:string}>('health-expiry',this.scope).some(e=>e.job_id===latest.job_id)){this.security.audit('health-expiry',this.scope,{job_id:latest.job_id},'RUNTIME_HEALTH_EXPIRED');this.security.invalidate(this.scope,'RUNTIME_HEALTH_CHANGED');}}for(const job of this.jobs()){if(job.status==='COMPLETED'&&job.next_due_at)this.schedule(job.project_id,job.next_due_at,job.id);if(job.status==='RUNNING'&&job.lease_expires_at)this.engine.createTimer({projectId:job.project_id,runId:null,planVersionId:null,aggregateType:'project',aggregateId:job.project_id,timerType:'scheduled_check',dueAt:job.lease_expires_at,payload:{monitor:'runtime-health-recovery'},dedupeKey:`runtime-health-recovery/${job.id}/${job.token}`,retry:{...defaultRetry,maxAttempts:3}});}}
  status(projectId:string){const latest=this.security.history<{observations:HealthObservation[]}>('health',projectId).at(-1);return (latest?.observations??[]).map(o=>({...o,observed_status:o.expires_at<=this.security.now()?'EXPIRED':o.observed_status}));}
}
/** Local read-only endpoint; no model generation, remote redirect or arbitrary URL is permitted. */
export function proxyHealthProbe(url:string):HealthProbe {
  const u=new URL(url);ensure(u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)&&!u.username&&!u.password&&!u.search&&!u.hash,'UNSAFE_HEALTH_ENDPOINT','Exact loopback required');
  return {component_id:'proxy',check_type:'PROXY',probe:async signal=>{const response=await fetch(new URL('/healthz',u),{redirect:'error',signal});if(!response.ok){await response.body?.cancel();return 'UNAVAILABLE';}const reader=response.body?.getReader();if(!reader)return 'UNKNOWN';let size=0,text='';try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>4096)return 'UNKNOWN';text+=Buffer.from(part.value).toString();}return JSON.parse(text).status==='HEALTHY'?'HEALTHY':'UNKNOWN';}finally{await reader.cancel().catch(()=>{});}}};
}
