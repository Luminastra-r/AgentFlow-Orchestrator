import { createRequire } from 'node:module';
import { dirname,resolve,relative,isAbsolute,extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { AuthorizedRuntimeFiles } from '../../infrastructure/runtime-discovery/authorized-files.js';
import { digest } from '../../infrastructure/security/inventory.js';
export interface PackageResolutionInput {specifier:string;anchors:readonly string[];mode:'import'|'require';conditions?:readonly string[];lockfile?:string}
export interface PackageResolution {specifier:string;mode:'import'|'require';package_name:string|null;package_version:string|null;manifest_path:string|null;manifest_hash:string|null;entrypoint:string|null;entrypoint_hash:string|null;real_path:string|null;package_type:string|null;lockfile:string|null;lock_status:'VERIFIED'|'UNKNOWN'|'CONFLICT'|'NOT_REQUESTED';dependencies:string[];files:{path:string;hash:string}[];status:'VERIFIED'|'PARTIAL'|'BLOCKED'|'UNKNOWN';reasons:string[]}
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
export class SafePackageResolver {
  constructor(readonly authorizedRoots:readonly string[]){}
  resolve(input:PackageResolutionInput):PackageResolution {
    const files=new AuthorizedRuntimeFiles(this.authorizedRoots,{allowAuthorizedLinks:true}),result:PackageResolution={specifier:input.specifier,mode:input.mode,package_name:null,package_version:null,manifest_path:null,manifest_hash:null,entrypoint:null,entrypoint_hash:null,real_path:null,package_type:null,lockfile:input.lockfile??null,lock_status:input.lockfile?'UNKNOWN':'NOT_REQUESTED',dependencies:[],files:[],status:'UNKNOWN',reasons:[]};
    const conditions=new Set(['node',input.mode,...input.conditions??[]]);
    const exists=(path:string)=>{try{return files.exists(path);}catch{return false;}};
    const select=(value:unknown,star:string|undefined,depth=0):string|null|undefined=>{
      if(depth>32)throw Error('EXPORT_DEPTH');if(typeof value==='string')return star===undefined?value:value.replaceAll('*',star);
      if(value===null)return null;if(Array.isArray(value)){for(const target of value){try{const chosen=select(target,star,depth+1);if(chosen)return chosen;}catch{/* Node arrays may skip invalid package targets */}}return undefined;}
      if(value&&typeof value==='object'){if(Object.keys(value).some(k=>/^\d+$/.test(k)))throw Error('INVALID_EXPORT_CONDITION');for(const [key,target] of Object.entries(value))if(key==='default'||conditions.has(key)){const selected=select(target,star,depth+1);if(selected!==undefined)return selected;}}
      return undefined;
    };
    const legacy=(path:string,requireMode:boolean):string=>{
      const candidates=[path,...(requireMode?['.js','.json','.node'].map(e=>path+e):[])];for(const candidate of candidates)if(exists(candidate)){try{files.read(candidate);return candidate;}catch{/* directory or inaccessible */}}
      if(requireMode){const manifest=resolve(path,'package.json');if(exists(manifest)){const p=obj(JSON.parse(files.read(manifest)));if(typeof p.main==='string')try{return legacy(resolve(path,p.main),true);}catch{/* index fallback */}}for(const ext of ['.js','.json','.node']){const candidate=resolve(path,'index'+ext);if(exists(candidate)){files.read(candidate);return candidate;}}}
      throw Error('ENTRY_MISSING');
    };
    try{
      if(!input.anchors.length||input.specifier.includes('\0'))throw Error('INVALID_PACKAGE_INPUT');
      let manifestPath:string|undefined,entry:string|undefined,manifest:Record<string,unknown>={},packageDir:string|undefined;
      if(input.specifier.startsWith('file:')||input.specifier.startsWith('.')||isAbsolute(input.specifier)){
        const path=input.specifier.startsWith('file:')?fileURLToPath(input.specifier):resolve(dirname(input.anchors[0]!),input.specifier);entry=legacy(path,input.mode==='require');
        let parent=dirname(entry);for(let i=0;i<32;i++){const candidate=resolve(parent,'package.json');if(exists(candidate)){manifestPath=candidate;break;}const next=dirname(parent);if(next===parent)break;parent=next;}
      }else{
        const matched=input.specifier.match(/^(@[^/]+\/[^/]+|[^/]+)(\/.*)?$/);if(!matched||input.specifier.includes('..')||input.specifier.startsWith('node:'))throw Error('UNSUPPORTED_SPECIFIER');const name=matched[1]!,subpath=matched[2]?'.'+matched[2]:'.';
        for(const anchor of input.anchors){files.authorize(anchor);for(const search of createRequire(resolve(anchor)).resolve.paths(name)??[]){const candidate=resolve(search,name,'package.json');if(exists(candidate)){manifestPath=candidate;break;}}if(manifestPath)break;}
        if(!manifestPath)throw Error('PACKAGE_MISSING');manifest=obj(JSON.parse(files.read(manifestPath)));packageDir=dirname(files.authorize(manifestPath));
        if(manifest.exports!==undefined){let selected:unknown=manifest.exports,star:string|undefined;
          if(selected&&typeof selected==='object'&&!Array.isArray(selected)&&Object.keys(selected).some(k=>k.startsWith('.'))){const map=obj(selected);if(Object.keys(map).some(k=>!k.startsWith('.')))throw Error('MIXED_EXPORT_KEYS');selected=map[subpath];
            if(selected===undefined){const patterns=Object.keys(map).filter(k=>k.includes('*')&&subpath.startsWith(k.split('*')[0]!)&&subpath.endsWith(k.split('*')[1]!)).sort((a,b)=>b.indexOf('*')-a.indexOf('*')||b.length-a.length);const pattern=patterns[0];if(pattern){const [head,tail]=pattern.split('*');star=subpath.slice(head!.length,tail!.length?subpath.length-tail!.length:undefined);selected=map[pattern];}}
          }else if(subpath!=='.')selected=undefined;
          const target=select(selected,star);if(!target||!target.startsWith('./'))throw Error('EXPORT_NOT_AVAILABLE');const path=resolve(packageDir,target),rel=relative(packageDir,path);if(rel.startsWith('..')||isAbsolute(rel)||rel.split(/[\\/]/).includes('node_modules'))throw Error('EXPORT_TARGET_ESCAPE');entry=legacy(path,false);
        }else entry=subpath==='.'?legacy(resolve(packageDir,typeof manifest.main==='string'?manifest.main:'index.js'),true):legacy(resolve(packageDir,subpath.slice(2)),input.mode==='require');
      }
      if(!entry||!manifestPath)throw Error('ENTRY_PACKAGE_IDENTITY_UNKNOWN');
      const raw=files.read(manifestPath);manifest=obj(JSON.parse(raw));result.manifest_path=files.authorize(manifestPath);result.manifest_hash=digest(raw);result.package_name=typeof manifest.name==='string'?manifest.name:null;result.package_version=typeof manifest.version==='string'?manifest.version:null;result.package_type=manifest.type==='module'?'module':'commonjs';result.dependencies=Object.keys({...obj(manifest.dependencies),...obj(manifest.peerDependencies),...obj(manifest.optionalDependencies)});
      result.entrypoint=files.authorize(entry);result.real_path=result.entrypoint;files.read(result.entrypoint);result.entrypoint_hash=files.observed.get(result.entrypoint)!;
      if(input.mode==='require'&&extname(entry)==='.mjs')result.reasons.push('REQUIRE_ESM_RUNTIME_DEPENDENT');
      if(!result.package_name||!result.package_version)result.reasons.push('PACKAGE_IDENTITY_UNKNOWN');
      if(input.lockfile){const rawLock=files.read(input.lockfile);let version:unknown,selectedAnchor=input.anchors[0]!;
        if(input.lockfile.endsWith('.json'))version=obj(obj(obj(JSON.parse(rawLock)).packages)[`node_modules/${result.package_name}`]).version;
        else {const document=parseDocument(rawLock,{uniqueKeys:true});if(document.errors.length||document.warnings.length)throw Error('INVALID_LOCK');const lock=obj(document.toJS({maxAliasCount:20}));if(!String(lock.lockfileVersion).startsWith('9.'))result.reasons.push('PNPM_VERSION_UNSUPPORTED');
          for(const anchor of input.anchors){const importer=relative(dirname(input.lockfile),dirname(anchor)).replaceAll('\\','/')||'.',node=obj(obj(lock.importers)[importer]);for(const group of ['dependencies','devDependencies','optionalDependencies']){const ref=obj(obj(node[group])[result.package_name??'']);if(ref.version!==undefined){version=ref.version;selectedAnchor=anchor;break;}}if(version!==undefined)break;}
          if(typeof version==='string'&&version.startsWith('link:')){const importer=selectedAnchor;const linked=resolve(dirname(importer),version.slice(5));if(files.authorize(linked)!==dirname(result.manifest_path))result.reasons.push('WORKSPACE_LINK_CONFLICT');version=result.package_version;}
          if(typeof version==='string')version=version.replace(/\(.*$/,'');
        }
        result.lock_status=version===undefined?'UNKNOWN':version===result.package_version&&!result.reasons.includes('WORKSPACE_LINK_CONFLICT')?'VERIFIED':'CONFLICT';if(result.lock_status!=='VERIFIED')result.reasons.push('LOCK_VERSION_'+result.lock_status);
      }
      result.status=result.lock_status==='CONFLICT'?'BLOCKED':result.reasons.length?'PARTIAL':'VERIFIED';
    }catch(e){result.reasons.push(e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:'PACKAGE_RESOLUTION_UNAVAILABLE');result.status=result.reasons.some(r=>/ESCAPE|UNAUTHORIZED/.test(r))?'BLOCKED':'UNKNOWN';}
    result.files=[...files.observed].map(([path,hash])=>({path,hash}));return result;
  }
}
