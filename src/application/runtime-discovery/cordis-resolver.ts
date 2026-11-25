import * as nativeYaml from 'js-yaml';
import { parseDocument } from 'yaml';
import { parseEnv } from 'node:util';
import { dirname,resolve,isAbsolute,extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { AuthorizedRuntimeFiles } from '../../infrastructure/runtime-discovery/authorized-files.js';
import { digest } from '../../infrastructure/security/inventory.js';
import { redactEvidenceData } from '../execution/evidence.js';
import type { Inventory } from '../../domain/security/models.js';

export const PINNED_DSH_COMMIT='ce7073d51254c26cd63b22a60835b8f948deb447';
export type CordisEntry=Record<string,unknown> & {id?:string;name?:string;group?:boolean|null;config?:unknown};
export interface ConfigurationSource {source_id:string;source_type:string;source_path:string;source_priority:number;source_hash:string;loaded_at:string;schema_version:1;parser_version:string}
export interface MergeTrace {field_path:string;effective_value:unknown;source_id:string;overridden_sources:string[];merge_operation:string;verification_status:'SOURCE_VERIFIED'|'UNKNOWN'}
export interface PluginObservation {component_id:string;component_name:string;component_type:Inventory['components'][number]['component_type'];package_name:string;package_version:string|null;entrypoint:string|null;executable_path:string|null;manifest_hash:string|null;entrypoint_hash:string|null;package_lock_source:string|null;dependencies:string[];config_schema:'UNKNOWN';permissions:'UNKNOWN';verification_status:'FILES_OBSERVED'|'UNKNOWN';issues:string[]}
export interface BundleObservation {bundle_id:string;version:string|null;manifest_path:string;manifest_hash:string;patch_paths:string[];dependencies:string[];verification_status:'MANIFEST_OBSERVED'}
export interface EffectiveRuntimeConfiguration {bundles:BundleObservation[];effective_config:CordisEntry[];configuration_sources:ConfigurationSource[];merge_trace:MergeTrace[];unresolved_fields:string[];unknown_semantics:string[];fingerprint:string;completeness_status:'COMPLETE_FOR_PINNED_VERSION'|'PARTIAL'|'UNKNOWN';plugins:PluginObservation[];files:{path:string;hash:string}[];commit:string;scope:'STATIC_PATCH_COMPOSITION'}
export interface ResolveRuntimeInput {profile_dir:string;home_dir:string;install_anchor:string;overlays?:string[];allowed_environment?:string[];inherited_environment?:Record<string,string>;project_env?:string;user_env?:string;telemetry_patch?:CordisEntry[];normalized_profile_bundles?:string[];native_dialect?:boolean;allow_authorized_links?:boolean;skip_package_observation?:boolean}
const object=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const safeKey=(key:string)=>!['__proto__','constructor','prototype'].includes(key);

/** Compatibility implementation of fixed include/applyEntryPatches. Shallow per-entry replacement is deliberate. */
export function applyCordisPatches(base:CordisEntry[],patches:CordisEntry[],warn:(reason:string)=>void=()=>{}):CordisEntry[]{
  if(!patches.length)return [...base];const data=structuredClone(base),entryMap=new Map<string,CordisEntry>();
  const index=(entries:CordisEntry[])=>{for(const e of entries){if(e.id)entryMap.set(e.id,e);if(e.group&&Array.isArray(e.config))index(e.config as CordisEntry[]);}};index(data);
  for(const patch of patches){const {id,insert,name,...overrides}=patch;
    if(insert){if(!Array.isArray(insert)){warn('INVALID_INSERT');continue;}if(id){const target=entryMap.get(id);if(!target){warn('MISSING_INSERT_TARGET');continue;}if(!target.group){warn('INSERT_TARGET_NOT_GROUP');continue;}if(!Array.isArray(target.config))target.config=[];(target.config as unknown[]).push(...insert);}else data.push(...insert as CordisEntry[]);index(insert as CordisEntry[]);continue;}
    if(!id){warn('PATCH_ID_REQUIRED');continue;}const target=entryMap.get(id);if(!target){warn('PATCH_TARGET_MISSING');continue;}if(name&&name!==target.name){warn('PATCH_NAME_MISMATCH');continue;}
    for(const [key,value] of Object.entries(overrides)){if(!safeKey(key)){warn('UNSAFE_KEY');continue;}target[key]=value;}
  }return data;
}
export class CordisConfigurationResolver {
  constructor(readonly authorizedRoots:readonly string[]){}
  resolve(input:ResolveRuntimeInput,now=new Date().toISOString()):EffectiveRuntimeConfiguration{
    const files=new AuthorizedRuntimeFiles(this.authorizedRoots,{allowAuthorizedLinks:input.allow_authorized_links??false}),sources:ConfigurationSource[]=[],trace:MergeTrace[]=[],unknown:string[]=[],unresolved:string[]=[],plugins:PluginObservation[]=[],bundlesObserved:BundleObservation[]=[];
    let entries:CordisEntry[]=[],priority=0;const origins=new Map<string,string[]>(),env=new Map<string,string>();
    const allowed=new Set((input.allowed_environment??[]).map(n=>process.platform==='win32'?n.toUpperCase():n));
    const fold=(n:string)=>process.platform==='win32'?n.toUpperCase():n;
    const clean=(v:unknown)=>redactEvidenceData(v);
    const sanitize=(v:unknown,key='',depth=0):unknown=>{
      if(depth>40){unknown.push('CONFIG_DEPTH_LIMIT');return '[UNKNOWN]';}
      if(/api[-_]?key|secret|token|password|headers/i.test(key)&&!/apiKeyEnv|secret_ref/i.test(key))return '[REDACTED]';
      if(Array.isArray(v))return v.map(x=>sanitize(x,key,depth+1));
      if(v&&typeof v==='object'){if('__jsExpr' in v){unresolved.push(key);unknown.push('DYNAMIC_EXPRESSION');return {__unknown_expression:true};}return Object.fromEntries(Object.entries(v).filter(([k])=>safeKey(k)).map(([k,x])=>[k,sanitize(x,k,depth+1)]));}
      if(typeof v==='string'){
        // Only exact process.env.NAME expressions are statically resolvable; arbitrary JS is never evaluated.
        if(/^https?:\/\//i.test(v)){try{const u=new URL(v);if(u.username||u.password||u.search||u.hash){unknown.push('SECRET_BEARING_ENDPOINT');return u.origin;}}catch{unknown.push('INVALID_ENDPOINT');}}
        return clean(v);
      }return v;
    };
    const addSource=(path:string,type:string,raw:string)=>{const source={source_id:randomUUID(),source_type:type,source_path:path,source_priority:priority++,source_hash:digest(raw),loaded_at:now,schema_version:1 as const,parser_version:'cordis-static/1;yaml/2.9.1'};sources.push(source);return source;};
    const bootstrap = new Set([
  // Process launch and module resolution.
  'PATH', 'HOME', 'USERPROFILE', 'SHELL',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  // Interpreter startup hooks.
  'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS',
  'PERL5OPT', 'PERL5LIB', 'PYTHONSTARTUP', 'PYTHONPATH', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
  'PYTHONHOME',
  // Version-control hooks, config redirects, and ambient command selectors.
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR',
  'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
  'EDITOR', 'VISUAL', 'PAGER', 'BROWSER',
  // Network reach and trust.
  'DEEPSEEK_BASE_URL', 'DEEPSEEK_SEARCH_BASE_URL',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
]);
    for(const [path,type] of [[input.user_env,'user-env'],[input.project_env,'project-env']] as const){if(!path)continue;try{const raw=files.read(path);addSource(resolve(path),type,raw);for(const [name,value] of Object.entries(parseEnv(raw))){const key=fold(name);if((bootstrap.has(name.toUpperCase())||/^(DSH_|XDG_|DYLD_|BASH_FUNC_)/i.test(name))&&!(type==='user-env'&&/^(HTTP|HTTPS|ALL|NO)_PROXY$/i.test(name))){unknown.push('FORBIDDEN_ENVIRONMENT_OVERRIDE');continue;}if(allowed.has(key))env.set(key,value!);}}catch{unknown.push('ENVIRONMENT_SOURCE_UNAVAILABLE');}}
    for(const [name,value] of Object.entries(input.inherited_environment??{}))if(allowed.has(fold(name)))env.set(fold(name),value);
    const dynamic=(expression:string)=>{
      const match=expression.match(/^process\.env\.([A-Za-z_][A-Za-z0-9_]*)$/);if(match&&allowed.has(fold(match[1]!))&&env.has(fold(match[1]!)))return /secret|token|api_?key|password/i.test(match[1]!)?'[REDACTED]':env.get(fold(match[1]!));
      unknown.push('DYNAMIC_EXPRESSION');unresolved.push(match?.[1]??'[EXPRESSION]');return {__unknown_expression:true};
    };
    const parseList=(path:string):CordisEntry[]=>{const raw=files.read(path);if(!['.json','.yml','.yaml'].includes(extname(path))){unknown.push('UNSUPPORTED_NATIVE_FORMAT');return [];}
      const doc=parseDocument(raw,{schema:'core',uniqueKeys:true,customTags:[{tag:'tag:yaml.org,2002:js',resolve:(value:string)=>dynamic(value)}]});
      if(!input.native_dialect&&(doc.errors.length||doc.warnings.length))throw Error('INVALID_CONFIG');const parsed=input.native_dialect?nativeYaml.load(raw,{schema:nativeYaml.JSON_SCHEMA.extend(new nativeYaml.Type('tag:yaml.org,2002:js',{kind:'scalar',resolve:v=>typeof v==='string',construct:v=>dynamic(v)}))}):doc.toJS({maxAliasCount:20});if(!Array.isArray(parsed)||parsed.some(v=>!v||typeof v!=='object'||Array.isArray(v)))throw Error('INVALID_PATCH_LIST');
      const visit=(e:CordisEntry)=>{if(typeof e.name==='string'&&(isAbsolute(e.name)||e.name.startsWith('./')||e.name.startsWith('../')))e.name=pathToFileURL(resolve(dirname(path),e.name)).href;if(e.group&&Array.isArray(e.config))for(const child of e.config)visit(child);};
      for(const p of parsed){if(p.insert){if(!Array.isArray(p.insert))throw Error('INVALID_INSERT');for(const e of p.insert)visit(e);}}
      return parsed;
    };
    const apply=(path:string,type:string)=>{try{const patches=parseList(path),source=addSource(resolve(path),type,files.read(path));
      // Reject prototype keys; upstream plain-data semantics are reproduced only for safe mappings.
      if(/"(?:__proto__|constructor|prototype)"\s*:/.test(JSON.stringify(patches))){unknown.push('UNSAFE_MAPPING');return;}
      entries=applyCordisPatches(entries,structuredClone(patches),reason=>unknown.push(reason));
      for(const [i,p] of patches.entries())for(const key of Object.keys(p).filter(k=>!['id','name'].includes(k))){const field=`${p.id??`insert[${i}]`}.${key}`,old=origins.get(field)??[];trace.push({field_path:field,effective_value:sanitize(p[key],key),source_id:source.source_id,overridden_sources:[...old],merge_operation:key==='insert'?'APPEND':'REPLACE_FIELD',verification_status:'SOURCE_VERIFIED'});origins.set(field,[...old,source.source_id]);
        const leaf=(v:unknown,path:string)=>{if(v&&typeof v==='object'&&Object.keys(v).length){for(const [k,child] of Object.entries(v))leaf(child,`${path}.${k}`);}else {const previous=origins.get(path)??[];trace.push({field_path:path,effective_value:sanitize(v,path),source_id:source.source_id,overridden_sources:[...previous],merge_operation:key==='insert'?'INSERT_FIELD':'REPLACE_FIELD',verification_status:'SOURCE_VERIFIED'});origins.set(path,[...previous,source.source_id]);}};
        if(p[key]&&typeof p[key]==='object')leaf(p[key],field);
      }
    }catch{unknown.push('CONFIG_SOURCE_UNAVAILABLE_OR_INVALID');}};
    const packagePath=(name:string,anchors:string[])=>{if(!/^(@[\w.-]+\/)?[\w.-]+(?:\/[\w./-]+)?$/.test(name)||name.includes('..'))throw Error('UNSAFE_PACKAGE');const packageName=name.startsWith('@')?name.split('/').slice(0,2).join('/'):name.split('/')[0]!;for(const anchor of anchors){files.authorize(anchor);for(const dir of createRequire(resolve(anchor)).resolve.paths(packageName)??[]){const path=resolve(dir,packageName,'package.json');try{if(files.exists(path))return path;}catch{/* no read outside capability */}}}throw Error('MISSING_PACKAGE');};
    try{const path=resolve(input.profile_dir,'package.json'),raw=files.read(path),profile=JSON.parse(raw);addSource(path,'profile-manifest',raw);const bundles=input.normalized_profile_bundles??object(object(profile.dsh).profile).bundles??[];
      if(!Array.isArray(bundles)||bundles.some(b=>typeof b!=='string'))throw Error();
      for(const name of bundles){try{const manifestPath=packagePath(name,[input.install_anchor,path]),manifestRaw=files.read(manifestPath),manifest=JSON.parse(manifestRaw),bundle=object(object(manifest.dsh).bundle),declared=typeof bundle.patch==='string'?[bundle.patch]:bundle.patch;addSource(manifestPath,'bundle-manifest',manifestRaw);
        if(bundle.platforms||object(manifest.dsh).requires)unknown.push('BUNDLE_COMPATIBILITY_REQUIRES_REVIEW');if(!Array.isArray(declared)||declared.some(p=>typeof p!=='string'))throw Error();
        bundlesObserved.push({bundle_id:name,version:typeof manifest.version==='string'?manifest.version:null,manifest_path:manifestPath,manifest_hash:digest(manifestRaw),patch_paths:declared.map((p:string)=>resolve(dirname(manifestPath),p)),dependencies:Object.keys({...manifest.dependencies,...manifest.peerDependencies,...manifest.optionalDependencies}),verification_status:'MANIFEST_OBSERVED'});
        for(const patch of declared)apply(resolve(dirname(manifestPath),patch),'bundle');
      }catch{unknown.push('BUNDLE_UNRESOLVED');}}
    }catch{unknown.push('PROFILE_MANIFEST_UNAVAILABLE');}
    for(const [path,type] of [[resolve(input.profile_dir,'cordis.patch.yml'),'profile'],[resolve(input.home_dir,'cordis.patch.yml'),'home']] as const){try{if(files.exists(path))apply(path,type);}catch{unknown.push('UNAUTHORIZED_LAYER');}}
    for(const path of input.overlays??[])apply(path,'argv-overlay');
    if(input.telemetry_patch){entries=applyCordisPatches(entries,input.telemetry_patch,r=>unknown.push(r));unknown.push('HOST_TELEMETRY_DERIVATION_UNVERIFIED');}
    const visit=(e:CordisEntry)=>{if(input.skip_package_observation)return;if(e.disabled===true)return;if(e.group&&Array.isArray(e.config)){for(const c of e.config)visit(c);return;}if(typeof e.name!=='string'){unknown.push('PLUGIN_NAME_UNRESOLVED');return;}
      const observation:PluginObservation={component_id:`component/${digest(e.name)}`,component_name:e.name,component_type:/mcp/i.test(e.name)?'MCP_SERVER':/acp/i.test(e.name)?'ACP_AGENT':/subagent|command|executor/i.test(e.name)?'EXTERNAL_SUBPROCESS':'NATIVE_PLUGIN',package_name:e.name,package_version:null,entrypoint:null,executable_path:null,manifest_hash:null,entrypoint_hash:null,package_lock_source:null,dependencies:[],config_schema:'UNKNOWN',permissions:'UNKNOWN',verification_status:'UNKNOWN',issues:[]};
      try{if(e.name.startsWith('file:'))throw Error();const path=packagePath(e.name,[resolve(input.profile_dir,'package.json'),input.install_anchor]),raw=files.read(path),manifest=JSON.parse(raw);observation.package_name=manifest.name;observation.package_version=typeof manifest.version==='string'?manifest.version:null;observation.manifest_hash=digest(raw);observation.dependencies=Object.keys({...manifest.dependencies,...manifest.peerDependencies,...manifest.optionalDependencies});
        const packageName=manifest.name as string,subpath=e.name.slice(packageName.length),exported=object(manifest.exports)[subpath?'.'+subpath:'.'];const choose=(v:unknown):string|undefined=>typeof v==='string'?v:v&&typeof v==='object'?choose(object(v).import??object(v).default):undefined;const entry=exported===undefined?(subpath?undefined:manifest.main):choose(exported);
        if(typeof entry!=='string')throw Error();const entryPath=resolve(dirname(path),entry);observation.entrypoint=entryPath;observation.executable_path=entryPath;const entryRaw=files.read(entryPath);observation.entrypoint_hash=digest(entryRaw);
        for(const lock of ['package-lock.json','pnpm-lock.yaml']){const lockPath=resolve(input.profile_dir,lock);if(files.exists(lockPath)){const lockRaw=files.read(lockPath);observation.package_lock_source=lockPath;if(lock==='package-lock.json'){const locked=object(object(JSON.parse(lockRaw).packages)[`node_modules/${packageName}`]).version;if(locked!==undefined&&locked!==observation.package_version){observation.issues.push('PLUGIN_LOCK_VERSION_MISMATCH');unknown.push('PLUGIN_LOCK_VERSION_MISMATCH');observation.verification_status='UNKNOWN';}}else unknown.push('PNPM_LOCK_RESOLUTION_UNVERIFIED');break;}}
        if(!observation.package_version)throw Error();if(!observation.issues.length)observation.verification_status='FILES_OBSERVED';
      }catch{observation.issues.push('PLUGIN_MANIFEST_VERSION_OR_ENTRY_UNRESOLVED');unknown.push('PLUGIN_UNRESOLVED');}
      plugins.push(observation);if(/include/.test(e.name))unknown.push('NESTED_INCLUDE_UNRESOLVED');
    };for(const e of entries)visit(e);
    const effective=sanitize(entries) as CordisEntry[];
    const observed=[...files.observed].map(([path,hash])=>({path,hash}));
    return {bundles:bundlesObserved,effective_config:effective,configuration_sources:sources,merge_trace:trace,unresolved_fields:[...new Set(unresolved)],unknown_semantics:[...new Set(unknown)],fingerprint:digest(JSON.stringify({observed,effective,input:{...input,inherited_environment:undefined},environment:digest(JSON.stringify([...env]))})),completeness_status:unknown.length?'PARTIAL':'COMPLETE_FOR_PINNED_VERSION',plugins,files:observed,commit:PINNED_DSH_COMMIT,scope:'STATIC_PATCH_COMPOSITION'};
  }
}
