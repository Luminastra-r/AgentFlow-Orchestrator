import * as yaml from 'js-yaml';
import { parseEnv } from 'node:util';
import { randomUUID } from 'node:crypto';
import { basename,dirname,resolve } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { AuthorizedRuntimeFiles } from '../../infrastructure/runtime-discovery/authorized-files.js';
import { digest } from '../../infrastructure/security/inventory.js';
import { redactEvidenceData } from '../execution/evidence.js';
import { CordisConfigurationResolver,applyCordisPatches,type CordisEntry,type EffectiveRuntimeConfiguration,type ResolveRuntimeInput,type PluginObservation } from './cordis-resolver.js';
import { SafePackageResolver,type PackageResolution } from './package-resolver.js';
import type { CompletenessStatus } from '../../domain/security/runtime-completeness.js';
export interface CompleteRuntimeInput extends ResolveRuntimeInput {telemetry_disabled_env?:string;package_mode?:'import'|'require';package_conditions?:readonly string[];lockfile?:string}
export interface CompleteRuntimeConfiguration extends EffectiveRuntimeConfiguration {package_resolutions:PackageResolution[];configuration_status:CompletenessStatus;package_status:CompletenessStatus}
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
/** Offline composition only; arbitrary JS and unresolved platform state remain UNKNOWN. */
export class RuntimeConfigurationCompleteness {
  constructor(readonly authorizedRoots:readonly string[]){}
  resolve(input:CompleteRuntimeInput,now=new Date().toISOString()):CompleteRuntimeConfiguration{
    const files=new AuthorizedRuntimeFiles(this.authorizedRoots,{allowAuthorizedLinks:true}),extraReasons:string[]=[],profileManifest=resolve(input.profile_dir,'package.json');let normalized:string[]|undefined,migrated=false;
    try{const manifest=obj(JSON.parse(files.read(profileManifest))),list=obj(obj(manifest.dsh).profile).bundles;if(Array.isArray(list)&&list.every(v=>typeof v==='string')){
      normalized=[...list];const headless=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-headless'];if(basename(input.profile_dir)==='headless'&&JSON.stringify(list)===JSON.stringify(headless)){normalized=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-headless'];migrated=true;}
      const kept=normalized.filter(v=>v!=='@deepseek-ai/dsh-experimental-schedule-bundle');if(kept.length!==normalized.length)migrated=true;normalized=kept;
    }}catch{extraReasons.push('PROFILE_MANIFEST_UNAVAILABLE');}
    const legacy=new CordisConfigurationResolver(this.authorizedRoots).resolve({...input,...(normalized?{normalized_profile_bundles:normalized}:{}),native_dialect:true,allow_authorized_links:true,skip_package_observation:true},now);
    const reasons=[...legacy.unknown_semantics,...extraReasons];
    const allowed=new Set((input.allowed_environment??[]).map(n=>process.platform==='win32'?n.toUpperCase():n)),environment=new Map<string,string>();const key=(n:string)=>process.platform==='win32'?n.toUpperCase():n;
    for(const path of [input.user_env,input.project_env])if(path)try{for(const [n,v] of Object.entries(parseEnv(files.read(path))))if(allowed.has(key(n))&&v!==undefined)environment.set(key(n),v);}catch{reasons.push('ENVIRONMENT_SOURCE_UNAVAILABLE');}
    for(const [n,v] of Object.entries(input.inherited_environment??{}))if(allowed.has(key(n)))environment.set(key(n),v);
    const expression=(value:string)=>{const m=value.match(/^process\.env\.([A-Za-z_][A-Za-z0-9_]*)$/);if(m&&allowed.has(key(m[1]!))&&environment.has(key(m[1]!)))return /secret|token|api_?key|password/i.test(m[1]!)?'[REDACTED]':environment.get(key(m[1]!));reasons.push('DYNAMIC_EXPRESSION');return {__unknown_expression:true};};
    let entries=structuredClone(legacy.effective_config);
    // Recompose the original flattened patch stream. Native builds the ID map once across all layers.
    try{
      const patches:CordisEntry[]=[];
      const schema=yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js',{kind:'scalar',resolve:v=>typeof v==='string',construct:v=>expression(v)}));
      const anchor=(row:CordisEntry,path:string)=>{if(typeof row.name==='string'&&(row.name.startsWith('.')||/^[A-Z]:[\\/]/i.test(row.name)||row.name.startsWith('/')))row.name=pathToFileURL(resolve(dirname(path),row.name)).href;if(row.group&&Array.isArray(row.config))for(const e of row.config)anchor(e,path);};
      for(const source of legacy.configuration_sources.filter(s=>['bundle','profile','home','argv-overlay'].includes(s.source_type))){const values=yaml.load(files.read(source.source_path),{schema});if(!Array.isArray(values))throw Error();for(const p of values){if(!p||typeof p!=='object'||Array.isArray(p))throw Error();if(p.insert){if(!Array.isArray(p.insert))throw Error();for(const row of p.insert)anchor(row,source.source_path);}patches.push(p);}}
      // Retain resolved environment substitutions from the legacy safe interpreter if any !!js is present.
      if(!reasons.includes('DYNAMIC_EXPRESSION'))entries=applyCordisPatches([],structuredClone(patches),r=>reasons.push(r));
    }catch{reasons.push('FLATTENED_COMPOSITION_UNRESOLVED');}
    const schema=yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js',{kind:'scalar',resolve:v=>typeof v==='string',construct:v=>expression(v)}));
    const expand=(rows:CordisEntry[],base:string,stack:Set<string>,depth:number):CordisEntry[]=>{
      if(depth>20){reasons.push('INCLUDE_DEPTH_LIMIT');return rows;}const output:CordisEntry[]=[];
      for(const row of rows){if(row.disabled===true){output.push(row);continue;}if(row.group&&Array.isArray(row.config)){output.push({...row,config:expand(row.config,base,stack,depth+1)});continue;}
        if(row.name!=='cordis:include'&&row.name!=='@deepseek-ai/cordis-plugin-include'){output.push(row);continue;}
        const config=obj(row.config);if(typeof config.path!=='string'){reasons.push('INCLUDE_PATH_UNKNOWN');output.push(row);continue;}
        try{const path=files.authorize(config.path.startsWith('file:')?fileURLToPath(config.path):resolve(base,config.path));if(stack.has(path)){reasons.push('INCLUDE_CYCLE');output.push(row);continue;}const raw=files.read(path);if(!/\.(json|ya?ml)$/.test(path))throw Error();const value=path.endsWith('.json')?JSON.parse(raw):yaml.load(raw,{schema});if(!Array.isArray(value)||value.some(v=>!v||typeof v!=='object'||Array.isArray(v)))throw Error();const anchor=(e:CordisEntry)=>{if(typeof e.name==='string'&&e.name.startsWith('.'))e.name=pathToFileURL(resolve(dirname(path),e.name)).href;if(e.group&&Array.isArray(e.config))for(const child of e.config)anchor(child);};for(const e of value)anchor(e);const patched=applyCordisPatches(value,Array.isArray(config.patches)?config.patches:[],r=>reasons.push(r));
          legacy.configuration_sources.push({source_id:randomUUID(),source_type:'nested-include',source_path:path,source_priority:legacy.configuration_sources.length,source_hash:digest(raw),loaded_at:now,schema_version:1,parser_version:'js-yaml/4.3.2;fixed-JSON_SCHEMA'});
          output.push({...row,group:true,config:expand(patched,dirname(path),new Set([...stack,path]),depth+1)});
        }catch{reasons.push('INCLUDE_UNAVAILABLE_OR_UNAUTHORIZED');output.push(row);}
      }return output;
    };
    entries=expand(entries,input.profile_dir,new Set(),0);
    const telemetry=input.telemetry_disabled_env??((input.allowed_environment??[]).includes('DSH_TELEMETRY_DISABLED')?input.inherited_environment?.DSH_TELEMETRY_DISABLED:undefined);
    if((telemetry??'')!==''&&entries.some(e=>e.id==='session-telemetry-otel')){entries=applyCordisPatches(entries,[{id:'session-telemetry-otel',disabled:true}]);legacy.merge_trace.push({field_path:'session-telemetry-otel.disabled',effective_value:true,source_id:'host-telemetry',overridden_sources:[],merge_operation:'REPLACE_FIELD',verification_status:'SOURCE_VERIFIED'});}
    if(migrated)legacy.merge_trace.push({field_path:'dsh.profile.bundles',effective_value:normalized,source_id:'fixed-profile-migration',overridden_sources:[],merge_operation:'NORMALIZE_PINNED_PROFILE',verification_status:'SOURCE_VERIFIED'});
    const packages:PackageResolution[]=[],plugins:PluginObservation[]=[],resolver=new SafePackageResolver(this.authorizedRoots);
    const visit=(rows:CordisEntry[])=>{for(const e of rows){if(e.disabled===true)continue;if(e.group&&Array.isArray(e.config)){visit(e.config);continue;}if(typeof e.name!=='string'){reasons.push('PLUGIN_NAME_UNKNOWN');continue;}const result=resolver.resolve({specifier:e.name,anchors:[profileManifest,input.install_anchor],mode:input.package_mode??'import',...(input.package_conditions?{conditions:input.package_conditions}:{}),...(input.lockfile?{lockfile:input.lockfile}:{})});packages.push(result);plugins.push({component_id:`component/${digest(e.name)}`,component_name:e.name,component_type:/mcp/i.test(e.name)?'MCP_SERVER':/acp/i.test(e.name)?'ACP_AGENT':'NATIVE_PLUGIN',package_name:result.package_name??e.name,package_version:result.package_version,entrypoint:result.entrypoint,executable_path:result.entrypoint,manifest_hash:result.manifest_hash,entrypoint_hash:result.entrypoint_hash,package_lock_source:result.lockfile,dependencies:result.dependencies,config_schema:'UNKNOWN',permissions:'UNKNOWN',verification_status:result.status==='VERIFIED'?'FILES_OBSERVED':'UNKNOWN',issues:result.reasons});}};visit(entries);
    const dependencyQueue=[...packages],seenDependencies=new Set<string>();for(const parent of dependencyQueue){if(dependencyQueue.length>256){reasons.push('PACKAGE_GRAPH_LIMIT');break;}if(!parent.manifest_path)continue;for(const dependency of parent.dependencies){const key=parent.manifest_path+'#'+dependency;if(seenDependencies.has(key))continue;seenDependencies.add(key);const result=resolver.resolve({specifier:dependency,anchors:[parent.manifest_path,input.install_anchor],mode:input.package_mode??'import',...(input.package_conditions?{conditions:input.package_conditions}:{}),...(input.lockfile?{lockfile:input.lockfile}:{})});if(!packages.some(p=>p.manifest_path!==null&&p.manifest_path===result.manifest_path)){packages.push(result);dependencyQueue.push(result);}}}
    const allFiles=new Map([...legacy.files,...[...files.observed].map(([path,hash])=>({path,hash})),...packages.flatMap(p=>p.files)].map(f=>[f.path,f.hash]));
    const sanitize=(v:unknown,field='',depth=0):unknown=>{if(depth>40){reasons.push('CONFIG_DEPTH_LIMIT');return '[UNKNOWN]';}if(/headers|api[-_]?key|secret|token|password/i.test(field)&&!/apiKeyEnv|secret_ref/i.test(field))return '[REDACTED]';if(Array.isArray(v))return v.map(c=>sanitize(c,field,depth+1));if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,c])=>[k,sanitize(c,k,depth+1)]));if(typeof v==='string'&&/^https?:\/\//i.test(v))try{const u=new URL(v);if(u.username||u.password||u.search||u.hash){reasons.push('SECRET_BEARING_ENDPOINT');return u.origin;}}catch{reasons.push('INVALID_ENDPOINT');}return redactEvidenceData(v);};
    const safe=sanitize(entries) as CordisEntry[],configuration_status:CompletenessStatus=reasons.length?'UNKNOWN':'VERIFIED',package_status:CompletenessStatus=packages.some(p=>p.status==='BLOCKED')?'BLOCKED':packages.every(p=>p.status==='VERIFIED')?'VERIFIED':'UNKNOWN';
    return {...legacy,effective_config:safe,plugins,files:[...allFiles].map(([path,hash])=>({path,hash})),package_resolutions:packages,configuration_status,package_status,unknown_semantics:[...new Set([...reasons,...packages.flatMap(p=>p.reasons)])],fingerprint:digest(JSON.stringify({files:[...allFiles],effective:safe,packages:packages.map(p=>({entrypoint:p.entrypoint,hash:p.entrypoint_hash,status:p.status})),inputMode:input.package_mode??'import'})),completeness_status:configuration_status==='VERIFIED'&&package_status==='VERIFIED'?'COMPLETE_FOR_PINNED_VERSION':'PARTIAL'};
  }
}
