import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync,readlinkSync,lstatSync,realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { digest } from '../security/inventory.js';
import { ensure } from '../../domain/errors.js';
const execute=promisify(execFile);
export interface NativeProcess {pid:number;parent_pid:number;process_name:string;executable_path:string|null;start_time:string;status:'ALIVE'|'EXITED'|'UNKNOWN';error_category:string|null}
export interface ProcessDiscoveryAdapter {inspect(pid:number):Promise<NativeProcess>;children(pid:number):Promise<NativeProcess[]>}
export class WindowsProcessDiscoveryAdapter implements ProcessDiscoveryAdapter {
  constructor(readonly query:(filter:string)=>Promise<NativeProcess[]>=async filter=>{
    const script=`Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate | ConvertTo-Json -Compress`;
    const {stdout}=await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:2000,maxBuffer:262144});
    const value=stdout.trim()?JSON.parse(stdout):[];return (Array.isArray(value)?value:[value]).map((v:Record<string,unknown>)=>({pid:Number(v.ProcessId),parent_pid:Number(v.ParentProcessId),process_name:String(v.Name),executable_path:typeof v.ExecutablePath==='string'?v.ExecutablePath:null,start_time:String(v.CreationDate??'UNKNOWN'),status:'ALIVE',error_category:v.ExecutablePath?null:'PERMISSION_INSUFFICIENT'}));
  }){}
  private valid(pid:number){ensure(Number.isSafeInteger(pid)&&pid>0,'INVALID_PID','Positive PID required');}
  async inspect(pid:number){this.valid(pid);try{return (await this.query(`ProcessId=${pid}`))[0]??{pid,parent_pid:0,process_name:'UNKNOWN',executable_path:null,start_time:'UNKNOWN',status:'EXITED' as const,error_category:null};}catch{return {pid,parent_pid:0,process_name:'UNKNOWN',executable_path:null,start_time:'UNKNOWN',status:'UNKNOWN' as const,error_category:'PERMISSION_OR_QUERY_FAILURE'};}}
  async children(pid:number){this.valid(pid);return this.query(`ParentProcessId=${pid}`);}
}
export class LinuxProcessDiscoveryAdapter implements ProcessDiscoveryAdapter {
  constructor(readonly read:(path:string)=>string=path=>readFileSync(path,'utf8'),readonly link:(path:string)=>string=readlinkSync){}
  async inspect(pid:number):Promise<NativeProcess>{ensure(Number.isSafeInteger(pid)&&pid>0,'INVALID_PID','Positive PID required');try{
    const stat=this.read(`/proc/${pid}/stat`),end=stat.lastIndexOf(')'),fields=stat.slice(end+2).split(' '),parent=Number(fields[1]),start=fields[19];ensure(start,'INVALID_PROC_STAT','Start ticks required');
    return {pid,parent_pid:parent,process_name:stat.slice(stat.indexOf('(')+1,end),executable_path:this.link(`/proc/${pid}/exe`),start_time:`${this.read('/proc/sys/kernel/random/boot_id').trim()}:boot-ticks:${start}`,status:'ALIVE',error_category:null};
  }catch(e){return {pid,parent_pid:0,process_name:'UNKNOWN',executable_path:null,start_time:'UNKNOWN',status:(e as NodeJS.ErrnoException).code==='ENOENT'?'EXITED':'UNKNOWN',error_category:'PROC_READ_UNAVAILABLE'};}}
  async children(pid:number){ensure(Number.isSafeInteger(pid)&&pid>0,'INVALID_PID','Positive PID required');const values=this.read(`/proc/${pid}/task/${pid}/children`).trim().split(/\s+/).filter(Boolean).map(Number);return Promise.all(values.map(child=>this.inspect(child)));}
}
export interface ProcessObservation extends NativeProcess {observation_id:string;parent_component_id:string;runtime_profile_id:string;associated_agent_id:string|null;process_tree_id:string;process_generation:number;executable_hash:string|null;version:string|null;observed_at:string;command_line:'[OMITTED]';evidence_level:'PROCESS_OBSERVED'|'PROCESS_TREE_OBSERVED';classification:'PROCESS_ADDED'|'PROCESS_EXITED'|'UNKNOWN_PROCESS'|'UNCHANGED';orphaned:boolean}
export interface ManagedProcessRoot {pid:number;component_id:string;runtime_profile_id:string;agent_id:string|null;tree_id:string;expected_start_time:string|null}
/** Only explicit PIDs and their descendants are queried. No OS-wide process or environment enumeration. */
export class ManagedProcessDiscovery {
  private readonly roots=new Map<number,ManagedProcessRoot>();
  private readonly previous=new Map<number,ProcessObservation>();
  constructor(readonly adapter:ProcessDiscoveryAdapter,readonly executableAllowlist:readonly string[]=[],prior:readonly ProcessObservation[]=[]){for(const p of prior)this.previous.set(p.pid,p);}
  register(root:ManagedProcessRoot){ensure(Number.isSafeInteger(root.pid)&&root.pid>0,'INVALID_PID','Positive PID required');this.roots.set(root.pid,{...root});}
  async inspectAuthorized(pid:number){ensure(this.roots.has(pid)||this.previous.has(pid),'UNAUTHORIZED_PID','PID is not managed or explicitly authorized');const observed=await this.adapter.inspect(pid),expected=this.roots.get(pid)?.expected_start_time??this.previous.get(pid)?.start_time;if(observed.status==='ALIVE'&&expected&&expected!==observed.start_time)return {...observed,status:'UNKNOWN' as const,error_category:'PID_IDENTITY_CHANGED'};return observed;}
  async discover(now=new Date().toISOString()):Promise<ProcessObservation[]>{
    const observations:ProcessObservation[]=[],seen=new Set<number>();const queue=[...this.roots.values()].map(root=>({root,pid:root.pid,depth:0}));
    for(const old of this.previous.values())if(!queue.some(x=>x.pid===old.pid)){const root=[...this.roots.values()].find(r=>r.tree_id===old.process_tree_id);if(root)queue.push({root,pid:old.pid,depth:1});}
    while(queue.length){ensure(seen.size<256,'PROCESS_TREE_LIMIT','Process tree bound reached');const {root,pid,depth}=queue.shift()!;if(seen.has(pid))continue;seen.add(pid);const p=await this.adapter.inspect(pid),old=this.previous.get(pid);let hash:string|null=null;
      if(p.executable_path&&this.executableAllowlist.includes(p.executable_path))try{ensure(!lstatSync(p.executable_path).isSymbolicLink()&&realpathSync(p.executable_path)===p.executable_path&&lstatSync(p.executable_path).size<=134217728,'EXECUTABLE_LIMIT','Executable size bound');hash=digest(readFileSync(p.executable_path));}catch{/* identity remains UNKNOWN */}
      const reused=!!old&&old.start_time!==p.start_time&&p.status==='ALIVE',mismatch=root.expected_start_time!==null&&depth===0&&root.expected_start_time!==p.start_time;
      const observation:ProcessObservation={...p,observation_id:randomUUID(),parent_component_id:root.component_id,runtime_profile_id:root.runtime_profile_id,associated_agent_id:root.agent_id,process_tree_id:root.tree_id,process_generation:(old?.process_generation??1)+(reused?1:0),executable_hash:hash,version:null,observed_at:now,command_line:'[OMITTED]',evidence_level:depth?'PROCESS_TREE_OBSERVED':'PROCESS_OBSERVED',classification:p.status==='EXITED'?'PROCESS_EXITED':p.status==='UNKNOWN'||reused||mismatch||depth>0&&!old?'UNKNOWN_PROCESS':old?'UNCHANGED':'PROCESS_ADDED',orphaned:depth>0&&![...this.previous.values()].some(parent=>parent.pid===p.parent_pid&&parent.status==='ALIVE')};
      observations.push(observation);this.previous.set(pid,observation);
      if(p.status==='ALIVE'&&!reused&&!mismatch&&depth<16)try{for(const child of await this.adapter.children(pid))queue.push({root,pid:child.pid,depth:depth+1});}catch{observation.error_category='CHILD_QUERY_UNAVAILABLE';observation.classification='UNKNOWN_PROCESS';}
    }return observations;
  }
}
