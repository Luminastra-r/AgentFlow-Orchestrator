import { watch,type FSWatcher } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { EffectiveRuntimeConfiguration,ResolveRuntimeInput } from './cordis-resolver.js';
import { CordisConfigurationResolver } from './cordis-resolver.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import type { Inventory } from '../../domain/security/models.js';
import type { HealthProbe } from './health-monitor.js';
import type { ManagedProcessDiscovery,ProcessObservation } from '../../infrastructure/runtime-discovery/processes.js';

export class RuntimeDriftMonitor {
  private dirty=true;
  private readonly watchers:FSWatcher[]=[];
  constructor(readonly security:RuntimeSecurity,readonly projectId:string,readonly profile:string,readonly resolver:CordisConfigurationResolver,readonly input:ResolveRuntimeInput,readonly processes?:ManagedProcessDiscovery){}
  watch(){for(const path of this.resolver.authorizedRoots)try{this.watchers.push(watch(path,{recursive:true},()=>{this.dirty=true;}));}catch{/* periodic hash reconciliation is authoritative */}}
  close(){for(const watcher of this.watchers)watcher.close();this.watchers.length=0;}
  async reconcile(){
    const resolution=this.resolver.resolve(this.input,this.security.now()),previous=this.security.history<{resolution:EffectiveRuntimeConfiguration}>('configuration',this.projectId).at(-1)?.resolution;
    if(previous?.fingerprint!==resolution.fingerprint){
      const changes:string[]=[];if(previous){
        const priorNames=new Map(previous.plugins.map(p=>[p.component_name,p])),names=new Map(resolution.plugins.map(p=>[p.component_name,p]));
        if(resolution.plugins.some(p=>!priorNames.has(p.component_name)))changes.push('PLUGIN_ADDED');if(previous.plugins.some(p=>!names.has(p.component_name)))changes.push('PLUGIN_REMOVED');if(resolution.plugins.some(p=>priorNames.get(p.component_name)?.package_version!==p.package_version))changes.push('PLUGIN_VERSION_CHANGED');
        if(JSON.stringify(previous.effective_config)!==JSON.stringify(resolution.effective_config))changes.push('PROVIDER_CHANGED');changes.push('CONFIGURATION_DRIFT');
      }
      this.security.audit('configuration',this.projectId,{resolution,changes,watch_hint:this.dirty},'RUNTIME_CONFIGURATION_RESOLVED');
      this.security.inventory(this.toInventory(resolution));for(const change of new Set(changes))this.security.invalidate(this.projectId,change);
    }
    if(this.processes){const observed=await this.processes.discover(this.security.now()),prior=this.security.history<{observations:ProcessObservation[]}>('process',this.projectId).at(-1)?.observations??[];
      const fingerprint=(items:ProcessObservation[])=>JSON.stringify(items.map(p=>[p.pid,p.start_time,p.parent_pid,p.executable_hash,p.status,p.process_generation]));
      if(fingerprint(observed)!==fingerprint(prior)){this.security.audit('process',this.projectId,{observations:observed},'RUNTIME_PROCESS_OBSERVED');for(const p of observed)if(p.classification!=='UNCHANGED')this.security.invalidate(this.projectId,p.classification);}
    }
    this.dirty=false;return resolution;
  }
  private toInventory(r:EffectiveRuntimeConfiguration):Inventory {
    const id=randomUUID(),destinations:Inventory['destinations']=[],discoveries:Inventory['discoveries']=[],issues=[...r.unknown_semantics];
    const visit=(value:unknown,path:string)=>{if(value&&typeof value==='object'){for(const [k,v] of Object.entries(value))visit(v,`${path}.${k}`);return;}discoveries.push({source:'effective-native',file_path:this.input.profile_dir,field_path:path,raw_hash:r.fingerprint,effective_value:value,discovered_at:this.security.now()});if(typeof value==='string'&&/^https?:\/\//.test(value))try{const url=new URL(value);destinations.push({destination_id:randomUUID(),url:url.origin,source:path,provider_id:path.match(/providers\.([^.]+)/)?.[1]??null});}catch{issues.push('INVALID_ENDPOINT');}};visit(r.effective_config,'config');
    return {id,project_id:this.projectId,runtime_profile_id:this.profile,discovered_at:this.security.now(),fingerprint:r.fingerprint,files:r.files,roots:r.files.filter(f=>/\.(json|jsonc|ya?ml|toml|env)$/i.test(f.path)||f.path.endsWith('.env')).map(f=>f.path),discoveries,components:r.plugins.map(p=>({component_id:p.component_id,component_name:p.component_name,component_type:p.component_type,source:p.entrypoint??'UNKNOWN',inventory_snapshot_id:id})),destinations,issues,completeness:'SCOPED_ONLY'};
  }
  probe():HealthProbe{return {component_id:'configuration-drift',check_type:'DRIFT',probe:async()=>{const r=await this.reconcile();return r.unknown_semantics.length?'UNKNOWN':'HEALTHY';}};}
}
