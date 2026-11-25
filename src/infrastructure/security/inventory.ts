import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename,extname, isAbsolute, relative, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { parse, type ParseError } from 'jsonc-parser';
import { ensure } from '../../domain/errors.js';
import type { Discovery, Inventory } from '../../domain/security/models.js';

export const digest = (value:string|Buffer):string => createHash('sha256').update(value).digest('hex');
export interface ConfigRoot { path:string; layer:'bundle'|'profile'|'home'|'overlay'|'system'|'project'|'plugin'|'unknown'; order?:number }
const ranks = {bundle:0,profile:1,home:2,overlay:3,system:4,project:4,plugin:4,unknown:4};
function inside(root:string,path:string){const r=relative(root,path);return !r.startsWith('..')&&!isAbsolute(r);}
/** Authorized roots are a host capability, never derived from a config include. No imports or commands execute. */
export class RuntimeInventoryScanner {
  private readonly roots:string[];
  constructor(authorizedRoots:readonly string[]){this.roots=authorizedRoots.map(p=>realpathSync(p));}
  scan(project_id:string,runtime_profile_id:string,sources:readonly ConfigRoot[],environment:Readonly<Record<string,string>>={},now=new Date().toISOString()):Inventory {
    const id=randomUUID(),files:Inventory['files']=[],discoveries:Discovery[]=[],components:Inventory['components']=[],destinations:Inventory['destinations']=[],issues:string[]=[];
    const ordered=[...sources].sort((a,b)=>ranks[a.layer]-ranks[b.layer]||(a.order??0)-(b.order??0));
    const roots:string[]=[],seen=new Set<string>();let total=0,nodes=0;
    const walk=(path:string,source:ConfigRoot,depth:number)=>{
      ensure(depth<=20,'INVENTORY_LIMIT','Directory depth limit');
      ensure(++nodes<=4096,'INVENTORY_LIMIT','Directory entry limit');
      ensure(!lstatSync(path).isSymbolicLink(),'UNAUTHORIZED_DIRECTORY','Links are not scanned');
      const actual=realpathSync(path);ensure(this.roots.some(r=>inside(r,actual)),'UNAUTHORIZED_DIRECTORY','Outside authorized roots');
      if(lstatSync(actual).isDirectory()){for(const entry of readdirSync(actual).sort())walk(resolve(actual,entry),source,depth+1);return;}
      if(!/\.(json|jsonc|ya?ml|toml|env)$/i.test(actual)&&!actual.endsWith('.env'))return;
      if(seen.has(actual))return;seen.add(actual);
      ensure(files.length<512,'INVENTORY_LIMIT','File limit');const size=lstatSync(actual).size;total+=size;
      ensure(size<=1048576&&total<=8388608,'INVENTORY_LIMIT','Config size limit');
      const raw=readFileSync(actual),hash=digest(raw);files.push({path:actual,hash});
      const suffix=extname(actual).toLowerCase();let data:unknown;
      try {
        if(suffix==='.toml'||suffix==='.env'){issues.push('UNSUPPORTED_CONFIG_FORMAT');return;}
        if(suffix==='.yaml'||suffix==='.yml'){
          const doc=parseDocument(raw.toString(),{uniqueKeys:true,customTags:[]});
          if(doc.errors.length||doc.warnings.length)throw Error();data=doc.toJS({maxAliasCount:20});
        }else{const errors:ParseError[]=[];data=parse(raw.toString(),errors,{allowTrailingComma:suffix==='.jsonc',disallowComments:suffix!=='.jsonc'});if(errors.length)throw Error();}
      }catch{issues.push('INVALID_OR_DYNAMIC_CONFIG');return;}
      if(Array.isArray(data))issues.push('CORDIS_PATCH_SEMANTICS_UNRESOLVED');
      if(/^(?:package|plugin|manifest)\.jsonc?$/.test(basename(actual))&&data&&typeof data==='object'&&!Array.isArray(data)){
        const manifest=data as Record<string,unknown>,name=typeof manifest.name==='string'&&/^[@a-z0-9_./-]{1,200}$/i.test(manifest.name)?manifest.name:'unknown-manifest';
        components.push({component_id:`component/${digest(actual+'#manifest')}`,component_name:name,component_type:'UNKNOWN_COMPONENT',source:`${actual}#manifest`,inventory_snapshot_id:id});
      }
      const visit=(value:unknown,field:string,depth:number)=>{
        if(depth>40){issues.push('CONFIG_DEPTH_LIMIT');return;}
        if(value&&typeof value==='object'){
          for(const [key,v] of Object.entries(value)){
            if(['__proto__','prototype','constructor'].includes(key)){issues.push('UNSAFE_CONFIG_KEY');continue;}
            const p=field?`${field}.${key}`:key;
            if(/(?:plugins|mcpServers|acp|extensions|providers)\.[^.]+$/.test(p)){
              const type=p.includes('providers.')?'MODEL_PROVIDER':p.includes('mcpServers.')?'MCP_SERVER':p.includes('acp.')?'ACP_AGENT':'UNKNOWN_COMPONENT';
              components.push({component_id:`component/${digest(actual+'#'+p)}`,component_name:key,component_type:type,source:`${actual}#${p}`,inventory_snapshot_id:id});
            }
            visit(v,p,depth+1);
          }return;
        }
        let resolved=value;
        if(/fallback/i.test(field)&&value!==false&&value!==null)issues.push('UNCONTROLLED_FALLBACK');
        if(/retry.*mode/i.test(field)&&value==='unbounded')issues.push('UNBOUNDED_RETRY');
        if(/include|\$ref/i.test(field))issues.push('UNRESOLVED_CONFIG_INCLUDE');
        if(typeof value==='string')resolved=value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,(_,name:string)=>{if(environment[name]===undefined){issues.push('MISSING_ENVIRONMENT_REFERENCE');return '[UNRESOLVED]';}return environment[name]!;});
        if(/(?:host(?:name)?|endpoint|base_?url)$/i.test(field)&&typeof resolved==='string'&&!/^(https?|tcp):\/\//i.test(resolved))issues.push('UNRESOLVED_NETWORK_TARGET');
        let safe:unknown='[OMITTED]';
        if(typeof resolved==='boolean'||typeof resolved==='number'||resolved===null)safe=resolved;
        if(/apiKeyEnv|envRef/i.test(field)&&typeof value==='string')safe=/^[A-Z_][A-Z0-9_]*$/.test(value)?value:'[REDACTED]';
        if(/secret|password|token|authorization|headers\.|api[-_]?key(?!Env)/i.test(field))safe='[REDACTED]';
        else if(typeof resolved==='string'&&/^(https?|tcp):\/\//i.test(resolved)){
          try{const u=new URL(resolved);if(u.username||u.password||u.search||u.hash)issues.push('SECRET_BEARING_ENDPOINT');
            safe=u.origin;destinations.push({destination_id:`destination/${digest(actual+'#'+field)}`,url:u.protocol==='tcp:'?`${u.protocol}//${u.host}`:u.origin,source:`${actual}#${field}`,provider_id:field.match(/providers\.([^.]+)/)?.[1]??null});
          }catch{issues.push('INVALID_ENDPOINT');}
        }else if(/command$|executable$|entrypoint$/i.test(field)&&typeof resolved==='string'){
          // Command contents/arguments may carry credentials. Store only an executable basename hint.
          const known=resolved.match(/(?:^|[\\/ ])(codex|claude|workbuddy|node|python)(?:\.exe)?(?:$| )/i)?.[1]??'unknown-executable';
          safe=known;components.push({component_id:`component/${digest(actual+'#'+field)}`,component_name:known,component_type:'EXTERNAL_SUBPROCESS',source:`${actual}#${field}`,inventory_snapshot_id:id});
        }
        if(typeof value==='string'&&/\$\{|\$\{\{|!!js|include|fallback/i.test(value))issues.push('DYNAMIC_VALUE_REQUIRES_REVIEW');
        discoveries.push({source:source.layer,file_path:actual,field_path:field,raw_hash:hash,effective_value:safe,discovered_at:now});
      };visit(data,'',0);
    };
    for(const source of ordered){
      const requested=resolve(source.path);ensure(this.roots.some(r=>inside(r,requested)),'UNAUTHORIZED_DIRECTORY','Outside authorized roots');
      roots.push(requested);
      if(ranks[source.layer]===4)issues.push('UNCONFIRMED_LAYER_PRECEDENCE');
      try{walk(requested,source,0);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')issues.push('MISSING_CONFIG');else throw e;}
    }
    if(!files.length)issues.push('MISSING_CONFIG');
    const fingerprint=digest(JSON.stringify({files,sources:ordered,environment:digest(JSON.stringify(environment))}));
    return {id,project_id,runtime_profile_id,discovered_at:now,fingerprint,files,roots,discoveries,components,destinations,issues:[...new Set(issues)],completeness:'SCOPED_ONLY'};
  }
}
