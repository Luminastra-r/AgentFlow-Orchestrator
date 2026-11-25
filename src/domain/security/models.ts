import { z } from 'zod';
import { Id, Utc, Hash, Text } from '../models.js';

export const SecurityMode = z.enum(['OBSERVE', 'ENFORCE', 'STRICT']);
export const ComponentType = z.enum(['NATIVE_PLUGIN','MCP_SERVER','ACP_AGENT','EXTERNAL_SUBPROCESS','MODEL_PROVIDER','CUSTOM_EXTENSION','UNKNOWN_COMPONENT']);
export const ComponentRegistration = z.strictObject({
  component_name: Text, component_type: ComponentType, version: Text,
  executable: Text.nullable(), entrypoint: Text.nullable(), adapter_id: Text.nullable(),
  permission_scope: z.array(Text), declared_network_access: z.array(Text), declared_model_access: z.array(Text),
  calls_model:z.boolean(), creates_subprocess:z.boolean(), accesses_network:z.boolean(), accesses_filesystem:z.boolean(),
  calls_agents:z.boolean(), direct_provider:z.boolean(), through_proxy:z.boolean(),
  verification_status:z.enum(['VERIFIED','UNVERIFIED']),
});
export const EgressRule = z.strictObject({destination_id:Text,hostname:Text,port:z.number().int().min(1).max(65535),
  protocol:z.enum(['http:','https:','tcp:']),destination_type:z.enum(['LOCAL_PROXY','MODEL_PROVIDER','AGENT_RUNTIME','TOOL_SERVICE','OTHER_SERVICE','UNKNOWN']),
  provider_id:Text.nullable(),allowed_components:z.array(Text),allowed_roles:z.array(Text),allowed_projects:z.array(Id),
  verification_status:z.enum(['VERIFIED','UNVERIFIED']),action:z.enum(['ALLOW','DENY','REQUIRE_REVIEW']),
  resolved_addresses:z.array(Text),dns_expires_at:Utc.nullable()});
export const SecurityPolicy = z.strictObject({version:Text,proxy_url:z.string().url().refine(value=>{const u=new URL(value);return u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)&&u.pathname==='/v1'&&!u.username&&!u.password&&!u.search&&!u.hash;},'Exact loopback Proxy /v1 URL required'),roles:z.array(Text).min(1),
  components:z.array(ComponentRegistration),destinations:z.array(EgressRule),
  credential_mapping_hash:Hash,credential_expires_at:Utc,credential_revoked:z.boolean(),
  scope:z.enum(['FIXTURE','CONTROLLED_APPLICATION','REAL_RUNTIME']),ttl_ms:z.number().int().min(1).max(86400000)})
  .refine(p=>new Set(p.components.map(c=>c.component_name)).size===p.components.length,'Ambiguous component registration')
  .refine(p=>new Set(p.destinations.map(d=>d.destination_id)).size===p.destinations.length,'Ambiguous destination ID');
export type SecurityPolicy = z.infer<typeof SecurityPolicy>;
export const Finding = z.strictObject({finding_id:Id,severity:z.enum(['CRITICAL','HIGH','MEDIUM','LOW','INFO']),category:Text,
  affected_component:Text.nullable(),affected_destination:Text.nullable(),evidence_reference:Text,description:Text,remediation:Text,
  status:z.enum(['NEW','ACKNOWLEDGED','FIXED','EXEMPTED','REOPENED'])});
export type Finding = z.infer<typeof Finding>;
export interface Discovery { source:string; file_path:string; field_path:string; raw_hash:string; effective_value:unknown; discovered_at:string }
export interface Inventory { id:string; project_id:string; runtime_profile_id:string; discovered_at:string; fingerprint:string;
  files:{path:string;hash:string}[]; roots:string[]; discoveries:Discovery[];
  components:{component_id:string;component_name:string;component_type:z.infer<typeof ComponentType>;source:string;inventory_snapshot_id:string}[];
  destinations:{destination_id:string;url:string;source:string;provider_id:string|null}[];
  issues:string[]; completeness:'SCOPED_ONLY'; }
export interface Assessment {id:string;project_id:string;runtime_profile_id:string;inventory_snapshot_id:string;policy_version:string;policy_hash:string;
  invalidation_id:string|null;exception_ids:string[];assessment_status:'PASS'|'WARNING'|'BLOCKED'|'UNKNOWN'|'EXPIRED'; findings:Finding[];assessed_at:string;expires_at:string;scope:string;os_enforcement:'NOT_VERIFIED'}
