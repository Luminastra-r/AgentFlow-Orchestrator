import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Ajv } from 'ajv';
import { z } from 'zod';
import type { Finding, Inventory, SecurityPolicy } from '../../domain/security/models.js';
import type { ModelProfile, RoleRoute } from '../../domain/model-gateway.js';
import type { ProcessObservation } from '../../infrastructure/runtime-discovery/processes.js';
import type { PluginObservation } from './cordis-resolver.js';

const nonempty=z.string().min(1).max(2048);
const endpoint=z.strictObject({hostname:nonempty,port:z.number().int().min(1).max(65535),protocol:z.enum(['http:','https:','tcp:'])});
const model=z.strictObject({provider_id:nonempty,profile_id:nonempty,role_id:nonempty,gateway_required:z.boolean()});
const filesystem=z.strictObject({roots:z.array(nonempty).max(128)});
const processScope=z.strictObject({executable:nonempty,argument_policy:z.enum(['NONE','EXACT','PREFIX']),arguments_hash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),children:z.boolean()});
export const CapabilityDeclarationSchema=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('MODEL_ACCESS'),scope:model}),
  z.strictObject({type:z.literal('NETWORK_ACCESS'),scope:endpoint}),
  z.strictObject({type:z.literal('FILESYSTEM_READ'),scope:filesystem}),
  z.strictObject({type:z.literal('FILESYSTEM_WRITE'),scope:filesystem}),
  z.strictObject({type:z.literal('PROCESS_EXECUTION'),scope:processScope}),
  z.strictObject({type:z.literal('ENVIRONMENT_ACCESS'),scope:z.strictObject({names:z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(128)})}),
  z.strictObject({type:z.literal('MCP_ACCESS'),scope:z.strictObject({server_ids:z.array(nonempty).max(128)})}),
  z.strictObject({type:z.literal('ACP_ACCESS'),scope:z.strictObject({agent_ids:z.array(nonempty).max(128)})}),
  z.strictObject({type:z.literal('EXTERNAL_PROVIDER_ACCESS'),scope:model}),
]);
export type CapabilityDeclaration=z.infer<typeof CapabilityDeclarationSchema>;
export type PluginVerificationStatus='VERIFIED'|'PARTIALLY_VERIFIED'|'CONFLICT'|'UNKNOWN';
export interface CapabilityValidation {
  type:CapabilityDeclaration['type'];declared_scope:CapabilityDeclaration['scope'];effective_scope:CapabilityDeclaration['scope']|null;
  source:string;verification_status:PluginVerificationStatus;evidence_reference:string;
}
export interface PluginValidationInput {
  plugin:PluginObservation;effective_config:unknown;
  schema?:{schema:unknown;source:string;evidence_reference:string};
  declarations:readonly {source:string;evidence_reference:string;capabilities:unknown;dynamic?:boolean}[];
  effective_capabilities?:readonly CapabilityDeclaration[];
  registration?:SecurityPolicy['components'][number];policy:SecurityPolicy;
  inventory:Pick<Inventory,'id'|'project_id'|'runtime_profile_id'|'components'>;
  resolution_fingerprint:string;profiles:readonly ModelProfile[];routes:readonly RoleRoute[];
  credential?:{mapping_hash:string;allowed_profiles:readonly string[];revoked:boolean;expires_at:string};
  gateway_allowed_profiles:readonly string[];processes?:readonly ProcessObservation[];resolved_dependencies?:readonly string[];now?:string;
}
export interface PluginValidationResult {
  component_id:string;schema_status:'VERIFIED'|'INVALID'|'UNKNOWN';capabilities:CapabilityValidation[];
  verification_status:PluginVerificationStatus;findings:Finding[];fingerprint:string;scope:'STATIC_DECLARATION_CONSISTENCY';
}
function hash(value:unknown):string {return createHash('sha256').update(stable(value)).digest('hex');}
function stable(value:unknown):string {
  if(Array.isArray(value))return `[${value.map(stable).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${stable((value as Record<string,unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value)??'null';
}
function declarationSet(value:unknown):string {
  if(Array.isArray(value))return `[${value.map(declarationSet).sort().join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${declarationSet((value as Record<string,unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value)??'null';
}
/** Reject non-JSON, accessor-bearing, cyclic and unbounded inputs before touching their values. */
function dataOnly(value:unknown):boolean {
  const seen=new Set<object>();let nodes=0,bytes=0;
  const visit=(v:unknown,depth:number):boolean=>{
    if(++nodes>10000||depth>64)return false;
    if(v===null||typeof v==='boolean')return true;
    if(typeof v==='number')return Number.isFinite(v);
    if(typeof v==='string'){bytes+=v.length;return bytes<=262144;}
    if(typeof v!=='object'||seen.has(v))return false;
    const proto=Object.getPrototypeOf(v);if(proto!==Object.prototype&&proto!==null&&!Array.isArray(v))return false;
    seen.add(v);
    for(const [key,d] of Object.entries(Object.getOwnPropertyDescriptors(v))){if(Array.isArray(v)&&key==='length')continue;if(!('value' in d)||!visit(d.value,depth+1))return false;}
    seen.delete(v);return true;
  };return visit(value,0);
}
function externalRef(value:unknown):boolean {
  if(!value||typeof value!=='object')return false;
  return Object.entries(value).some(([k,v])=>(['$ref','$dynamicRef','$recursiveRef'].includes(k)&&typeof v==='string'&&!v.startsWith('#'))||externalRef(v));
}
function pathApi(value:string){return /^[A-Za-z]:[\\/]/.test(value)?path.win32:path.posix;}
function absolute(value:string):boolean {const api=pathApi(value);return api.isAbsolute(value)&&!value.split(/[\\/]/).includes('..')&&!value.includes('*');}
function within(child:string,root:string):boolean {if(!absolute(child)||!absolute(root)||pathApi(child)!==pathApi(root))return false;const api=pathApi(root),rel=api.relative(root,child);return rel===''||!rel.startsWith(`..${api.sep}`)&&rel!=='..'&&!api.isAbsolute(rel);}
function covered(effective:CapabilityDeclaration,declared:CapabilityDeclaration):boolean {
  if(effective.type!==declared.type)return false;
  switch(effective.type){
    case 'FILESYSTEM_READ':case 'FILESYSTEM_WRITE':return effective.scope.roots.every(root=>(declared.scope as z.infer<typeof filesystem>).roots.some(d=>within(root,d)));
    case 'ENVIRONMENT_ACCESS':return effective.scope.names.every(name=>(declared.scope as {names:string[]}).names.includes(name));
    case 'MCP_ACCESS':return effective.scope.server_ids.every(name=>(declared.scope as {server_ids:string[]}).server_ids.includes(name));
    case 'ACP_ACCESS':return effective.scope.agent_ids.every(name=>(declared.scope as {agent_ids:string[]}).agent_ids.includes(name));
    default:return stable(effective.scope)===stable(declared.scope);
  }
}

/** Reports data-only static consistency. VERIFIED never asserts OS or runtime enforcement. */
export class PluginPermissionValidator {
  validate(input:PluginValidationInput):PluginValidationResult {
    const findings:Finding[]=[],capabilities:CapabilityValidation[]=[];
    const evidence=`plugin-evidence:sha256:${hash({inventory:input.inventory.id,resolution:input.resolution_fingerprint,component:input.plugin.component_id})}`;
    const finding=(category:string,description:string)=>findings.push({finding_id:randomUUID(),severity:'HIGH',category,affected_component:input.plugin.component_id,affected_destination:null,evidence_reference:evidence,description,remediation:'Provide consistent, explicit evidence for the same scoped runtime snapshot; reassess before unattended execution.',status:'NEW'});
    let schemaStatus:PluginValidationResult['schema_status']='UNKNOWN',unknown=false,conflict=false;
    if(!input.schema||!input.schema.evidence_reference||!input.schema.source||!dataOnly(input.schema.schema)||!dataOnly(input.effective_config)||externalRef(input.schema.schema)){
      unknown=true;finding('PLUGIN_SCHEMA_UNKNOWN','A data-only schema and configuration with local references and explicit evidence are required.');
    }else try{
      const ajv=new Ajv({strict:true,allErrors:false,coerceTypes:false,useDefaults:false,removeAdditional:false,logger:false});
      const validate=ajv.compile(input.schema.schema as object|boolean);
      if(validate(input.effective_config)){schemaStatus='VERIFIED';}else {schemaStatus='INVALID';conflict=true;finding('PLUGIN_SCHEMA_INVALID','Effective configuration fails the declared JSON Schema.');}
    }catch{schemaStatus='INVALID';conflict=true;finding('PLUGIN_SCHEMA_INVALID','The supplied JSON Schema is invalid or unsupported by the strict validator.');}
    if(!input.plugin.entrypoint||!input.plugin.entrypoint_hash||!input.plugin.manifest_hash||input.plugin.verification_status!=='FILES_OBSERVED'||input.plugin.issues.length){
      unknown=true;finding('PLUGIN_ENTRY_UNVERIFIED','Plugin entrypoint or manifest identity is unverified.');
    }
    const member=input.inventory.components.find(c=>c.component_id===input.plugin.component_id);
    if(!member||member.inventory_snapshot_id!==input.inventory.id||member.component_name!==input.plugin.component_name){unknown=true;finding('PLUGIN_ENTRY_UNVERIFIED','Plugin identity is not bound to the supplied inventory snapshot.');}
    if(input.plugin.dependencies.some(d=>!input.resolved_dependencies?.includes(d))){unknown=true;finding('PLUGIN_DEPENDENCY_UNRESOLVED','One or more declared dependencies lack resolution evidence.');}
    const registered=input.policy.components.find(c=>c.component_name===input.plugin.component_name);
    if(!input.registration||!registered||stable(input.registration)!==stable(registered)||registered.verification_status!=='VERIFIED'||registered.component_type!==input.plugin.component_type||registered.entrypoint!==input.plugin.entrypoint){unknown=true;finding('PLUGIN_PERMISSION_CONFLICT','Current component registration is missing, unverified or inconsistent.');}
    const declarations:{capability:CapabilityDeclaration;source:string;ref:string}[]=[];
    if(!input.declarations.length){unknown=true;finding('PLUGIN_PERMISSION_UNKNOWN','No explicit capability declaration was supplied.');}
    for(const declaration of input.declarations){
      if(declaration.dynamic||!declaration.source||!declaration.evidence_reference||!dataOnly(declaration.capabilities)){
        unknown=true;finding('PLUGIN_PERMISSION_UNKNOWN','Dynamic or unproven capability declarations remain unknown.');continue;
      }
      const parsed=z.array(CapabilityDeclarationSchema).max(256).safeParse(declaration.capabilities);
      if(!parsed.success){unknown=true;finding('PLUGIN_PERMISSION_UNKNOWN','An unsupported capability or malformed capability scope remains unknown.');continue;}
      for(const c of parsed.data)declarations.push({capability:c,source:`source:sha256:${hash(declaration.source)}`,ref:`declaration:sha256:${hash(declaration.evidence_reference)}`});
    }
    const effectiveParsed=dataOnly(input.effective_capabilities??null)?z.array(CapabilityDeclarationSchema).max(256).safeParse(input.effective_capabilities):null;
    const effective=effectiveParsed?.success?effectiveParsed.data:[];
    if(!effectiveParsed?.success){unknown=true;finding('PLUGIN_PERMISSION_UNKNOWN','Effective capability evidence is missing or invalid.');}
    for(const e of effective)if(!declarations.some(d=>covered(e,d.capability))){conflict=true;finding(e.type==='NETWORK_ACCESS'?'PLUGIN_UNDECLARED_NETWORK':e.type==='PROCESS_EXECUTION'?'PLUGIN_UNDECLARED_PROCESS':'PLUGIN_PERMISSION_CONFLICT','Effective capability exceeds the declared scope.');}
    // Independent sources must agree, rather than silently taking their union as authority.
    for(let i=0;i<input.declarations.length;i++)for(let j=i+1;j<input.declarations.length;j++){
      const a=input.declarations[i]!,b=input.declarations[j]!;
      if(!a.dynamic&&!b.dynamic&&dataOnly(a.capabilities)&&dataOnly(b.capabilities)&&declarationSet(a.capabilities)!==declarationSet(b.capabilities)){conflict=true;finding('PLUGIN_PERMISSION_CONFLICT','Independent capability declarations disagree.');}
    }
    const requireFlag=(value:boolean|undefined,category='PLUGIN_PERMISSION_CONFLICT')=>{if(!value){conflict=true;finding(category,'Capability is inconsistent with the current registered component or security policy.');}};
    for(const d of declarations){
      const c=d.capability,before=findings.length,seen=effective.filter(e=>e.type===c.type&&covered(e,c));
      switch(c.type){
        case 'NETWORK_ACCESS':{
          requireFlag(registered?.accesses_network);
          const e=c.scope;
          const declaredUrl=registered?.declared_network_access.some(value=>{try{const u=new URL(value);return !u.username&&!u.password&&u.protocol===e.protocol&&u.hostname.toLowerCase()===e.hostname.toLowerCase()&&Number(u.port||(u.protocol==='https:'?443:80))===e.port;}catch{return false;}});
          const applicable=input.policy.destinations.filter(r=>r.hostname.toLowerCase()===e.hostname.toLowerCase()&&r.port===e.port&&r.protocol===e.protocol&&r.allowed_components.includes(input.plugin.component_name)&&r.allowed_projects.includes(input.inventory.project_id)&&input.policy.roles.some(role=>r.allowed_roles.includes(role)));
          // Every current role needs an explicit allow; a restriction for any applicable
          // role defeats an overlapping allow regardless of ordering or verification flag.
          const restricted=applicable.some(r=>r.action==='DENY'||r.action==='REQUIRE_REVIEW');
          const allowed=input.policy.roles.every(role=>applicable.some(r=>r.action==='ALLOW'&&r.verification_status==='VERIFIED'&&r.allowed_roles.includes(role)));
          requireFlag(declaredUrl&&!e.hostname.includes('*')&&!e.hostname.includes('@')&&!e.hostname.includes('/')&&!restricted&&allowed,'PLUGIN_UNDECLARED_NETWORK');
          break;
        }
        case 'FILESYSTEM_READ':case 'FILESYSTEM_WRITE':requireFlag(registered?.accesses_filesystem&&c.scope.roots.every(root=>absolute(root)&&registered.permission_scope.some(allowed=>within(root,allowed))));break;
        case 'PROCESS_EXECUTION':requireFlag(registered?.creates_subprocess&&!!registered.adapter_id&&registered.executable===c.scope.executable&&absolute(c.scope.executable)&&(c.scope.argument_policy==='NONE'?c.scope.arguments_hash===null:c.scope.arguments_hash!==null),'PLUGIN_UNDECLARED_PROCESS');break;
        case 'ENVIRONMENT_ACCESS':requireFlag(c.scope.names.every(name=>registered?.permission_scope.includes(`env:${name}`)));break;
        case 'MCP_ACCESS':requireFlag(registered?.calls_agents&&c.scope.server_ids.every(id=>registered.permission_scope.includes(`mcp:${id}`)));break;
        case 'ACP_ACCESS':requireFlag(registered?.calls_agents&&c.scope.agent_ids.every(id=>registered.permission_scope.includes(`acp:${id}`)));break;
        case 'MODEL_ACCESS':case 'EXTERNAL_PROVIDER_ACCESS':{
          const scope=c.scope,profile=input.profiles.find(p=>p.model_profile_id===scope.profile_id),route=input.routes.find(r=>r.role_id===scope.role_id&&r.project_id===input.inventory.project_id)??input.routes.find(r=>r.role_id===scope.role_id&&!r.project_id),credential=input.credential;
          const routeAllows=route&&(route.model_profile_id===scope.profile_id||route.fallback.allowed&&route.fallback.profiles.includes(scope.profile_id));
          requireFlag(registered?.calls_model&&registered.through_proxy&&!registered.direct_provider&&scope.gateway_required&&registered.declared_model_access.includes(scope.profile_id)&&!!profile?.enabled&&profile.provider_id===scope.provider_id&&!!routeAllows&&input.policy.roles.includes(scope.role_id)&&!!credential&&!credential.revoked&&credential.mapping_hash===input.policy.credential_mapping_hash&&!input.policy.credential_revoked&&Date.parse(credential.expires_at)>Date.parse(input.now??new Date().toISOString())&&Date.parse(input.policy.credential_expires_at)>Date.parse(input.now??new Date().toISOString())&&credential.allowed_profiles.includes(scope.profile_id)&&input.gateway_allowed_profiles.includes(scope.profile_id),'PLUGIN_PROVIDER_MISMATCH');
          break;
        }
      }
      capabilities.push({type:c.type,declared_scope:c.scope,effective_scope:seen[0]?.scope??null,source:d.source,evidence_reference:d.ref,verification_status:findings.length>before?'CONFLICT':effectiveParsed?.success?'VERIFIED':'UNKNOWN'});
    }
    for(const p of input.processes??[]){
      if(p.parent_component_id!==input.plugin.component_id)continue;
      if(p.runtime_profile_id!==input.inventory.runtime_profile_id||p.status==='UNKNOWN'||!p.executable_path||!p.executable_hash||p.error_category){unknown=true;finding('PLUGIN_ENTRY_UNVERIFIED','Observed process identity is incomplete or belongs to a different runtime profile.');continue;}
      if(p.status==='ALIVE'&&!declarations.some(d=>d.capability.type==='PROCESS_EXECUTION'&&d.capability.scope.executable===p.executable_path&&(p.evidence_level!=='PROCESS_TREE_OBSERVED'||d.capability.scope.children))){conflict=true;finding('PLUGIN_UNDECLARED_PROCESS','Observed process executable or child process is undeclared.');}
    }
    // A registration claiming capabilities cannot be made safe by omitting its declarations.
    for(const [enabled,types] of [[registered?.calls_model,['MODEL_ACCESS','EXTERNAL_PROVIDER_ACCESS']],[registered?.accesses_network,['NETWORK_ACCESS']],[registered?.accesses_filesystem,['FILESYSTEM_READ','FILESYSTEM_WRITE']],[registered?.creates_subprocess,['PROCESS_EXECUTION']],[registered?.calls_agents,['MCP_ACCESS','ACP_ACCESS']]] as const){
      if(enabled&&!declarations.some(d=>(types as readonly string[]).includes(d.capability.type))){unknown=true;finding('PLUGIN_PERMISSION_UNKNOWN','A registered capability has no explicit scoped declaration.');}
    }
    const verification_status=conflict?'CONFLICT':unknown?'UNKNOWN':'VERIFIED';
    const fingerprint=hash({inventory:input.inventory.id,resolution:input.resolution_fingerprint,plugin:input.plugin,policy:input.policy,profiles:input.profiles,routes:input.routes,credential:input.credential??null,gateway:input.gateway_allowed_profiles,schema:input.schema&&dataOnly(input.schema.schema)?input.schema:null,config:dataOnly(input.effective_config)?input.effective_config:null,declarations:input.declarations.filter(d=>dataOnly(d.capabilities)),effective,processes:input.processes??[],dependencies:input.resolved_dependencies??[],schemaStatus,verification_status});
    return {component_id:input.plugin.component_id,schema_status:schemaStatus,capabilities,verification_status,findings,fingerprint,scope:'STATIC_DECLARATION_CONSISTENCY'};
  }
}
