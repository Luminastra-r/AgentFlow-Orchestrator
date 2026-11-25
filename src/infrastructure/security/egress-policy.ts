import { isIP } from 'node:net';
import { z } from 'zod';
import { EgressRule, SecurityPolicy } from '../../domain/security/models.js';

export const EgressPlanSchema=z.strictObject({platform:z.enum(['WINDOWS_FIREWALL','LINUX_NFTABLES']),
  policy_version:z.string(),status:z.literal('PREVIEW_ONLY'),enforcement:z.literal('NOT_VERIFIED'),
  default_action:z.literal('DENY'),address_families:z.tuple([z.literal('IPv4'),z.literal('IPv6')]),
  rules:z.array(EgressRule),runtime_proxy:z.string().url(),gateway_provider_access:z.literal('PINNED_ALLOWLIST_ONLY'),
  runtime_provider_access:z.literal('DENY'),unknown_egress:z.literal('DENY'),redirects:z.literal('DENY'),
  dns:z.literal('PIN_AND_REVIEW_CHANGES'),interfaces:z.literal('ALL'),proxy_failure:z.literal('DENY_WITHOUT_FALLBACK'),
  administrator_required:z.literal(true),prerequisites:z.array(z.string()),rollback:z.array(z.string()),implementation:z.array(z.string())});
export type EgressPlan=z.infer<typeof EgressPlanSchema>;
export interface EgressIsolation {
  inspectEgressPolicy():{enforcement:'NOT_VERIFIED';reason:string};
  generateEgressPolicy(policy:unknown,platform:EgressPlan['platform']):EgressPlan;
  validateEgressPolicy(plan:unknown):{valid:boolean;issues:string[];enforcement:'NOT_VERIFIED'};
  previewEgressChanges(plan:unknown):{plan:EgressPlan;validation:ReturnType<EgressIsolation['validateEgressPolicy']>;executed:false};
  verifyEgressEnforcement():{enforcement:'NOT_VERIFIED';reason:string};
}
/** Deliberately contains no child_process, shell, firewall API, or apply method. */
export class PreviewEgressIsolation implements EgressIsolation {
  inspectEgressPolicy(){return {enforcement:'NOT_VERIFIED' as const,reason:'No OS policy inspection or connection probe performed'};}
  generateEgressPolicy(input:unknown,platform:EgressPlan['platform']):EgressPlan{
    const p=SecurityPolicy.parse(input);
    return EgressPlanSchema.parse({platform,policy_version:p.version,status:'PREVIEW_ONLY',enforcement:'NOT_VERIFIED',default_action:'DENY',address_families:['IPv4','IPv6'],rules:p.destinations,runtime_proxy:p.proxy_url,
      gateway_provider_access:'PINNED_ALLOWLIST_ONLY',runtime_provider_access:'DENY',unknown_egress:'DENY',redirects:'DENY',dns:'PIN_AND_REVIEW_CHANGES',interfaces:'ALL',proxy_failure:'DENY_WITHOUT_FALLBACK',administrator_required:true,
      prerequisites:['Dedicated runtime identity including all descendants','Separate Gateway identity; prevent runtime credential and executable access','Approved numeric addresses with expiry; verify IPv4 and IPv6','Isolated deployment host or VM; assess effects on existing applications'],
      rollback:['Export existing OS policy and identity/network configuration before deployment','Stop new controlled operations; reconcile UNKNOWN operations without resubmission','Restore the exported policy and identity configuration under administrator control','Verify connectivity and remove only rules created by this deployment'],
      implementation:platform==='WINDOWS_FIREWALL'?[
        'Use isolated host/profile with default outbound deny; allow runtime identity to exact loopback Proxy port only',
        'Gateway identity may reach pinned Provider addresses on exact HTTPS ports',
        'Do not combine broad executable block rules with narrow allow rules: Windows block precedence defeats exceptions',
        'Resolve identity matching, loopback WFP behavior, service restrictions and child executables before deployment',
        'Verify all interfaces, IPv6, IP literals, redirects and direct-provider sockets on real Windows in Phase 4',
      ]:[
        'Dedicated network namespace and cgroup identities for runtime and Gateway; deny unknown descendant identities',
        'Use nftables inet output default-drop for both families and all interfaces; exact Proxy address and port permit',
        'Separate Gateway chain permits pinned Provider destination addresses and ports; established reply traffic scoped to approved flows',
        'Validate namespace-local loopback Proxy reachability, DNS resolver scope and input reply rules on real Linux in Phase 4',
      ]});
  }
  validateEgressPolicy(input:unknown){
    const parsed=EgressPlanSchema.safeParse(input);const issues:string[]=[];
    if(!parsed.success)return {valid:false,issues:['INVALID_PREVIEW_PLAN'],enforcement:'NOT_VERIFIED' as const};
    const p=parsed.data,proxy=new URL(p.runtime_proxy);
    if(!['127.0.0.1','[::1]'].includes(proxy.hostname)||proxy.protocol!=='http:'||proxy.username||proxy.password||proxy.search||proxy.hash)issues.push('PROXY_NOT_EXACT_LOOPBACK');
    const keys=new Map<string,string>();
    for(const r of p.rules){
      const key=JSON.stringify([r.hostname,r.port,r.protocol,[...r.allowed_components].sort(),[...r.allowed_roles].sort(),[...r.allowed_projects].sort()]);
      if(keys.has(key)&&keys.get(key)!==r.action)issues.push('RULE_CONFLICT');keys.set(key,r.action);
      if(r.action==='ALLOW'){
        if(r.verification_status!=='VERIFIED'||r.destination_type==='UNKNOWN'||r.hostname.includes('*')||!r.allowed_components.length||!r.allowed_roles.length||!r.allowed_projects.length)issues.push('UNKNOWN_OR_UNSCOPED_ALLOW');
        if(r.destination_type==='MODEL_PROVIDER'&&(r.protocol!=='https:'||!r.resolved_addresses.length||r.resolved_addresses.some(ip=>!isIP(ip))))issues.push('PROVIDER_ADDRESS_UNVERIFIED');
        if(r.destination_type==='MODEL_PROVIDER'&&r.allowed_components.some(c=>c!=='gateway'))issues.push('RUNTIME_DIRECT_PROVIDER_ALLOW');
      }
    }
    if(!p.rules.some(r=>r.action==='ALLOW'&&r.destination_type==='LOCAL_PROXY'&&r.hostname===proxy.hostname&&r.port===Number(proxy.port||80)&&r.protocol===proxy.protocol))issues.push('LOCAL_PROXY_ALLOW_MISSING');
    return {valid:!issues.length,issues:[...new Set(issues)],enforcement:'NOT_VERIFIED' as const};
  }
  previewEgressChanges(input:unknown){const plan=EgressPlanSchema.parse(input);return {plan,validation:this.validateEgressPolicy(plan),executed:false as const};}
  verifyEgressEnforcement(){return {enforcement:'NOT_VERIFIED' as const,reason:'Requires Phase 4 real OS deployment and independent socket tests'};}
}
