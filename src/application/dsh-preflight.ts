import { z } from 'zod';
export const MeteringManifestSchema=z.strictObject({
  proxy_url:z.string().url(),
  providers:z.record(z.string(),z.strictObject({api:z.literal('openai-completions'),baseURL:z.string().url(),apiKeyEnv:z.string().min(1),maxRetries:z.literal(0),retryPolicy:z.strictObject({mode:z.literal('normal'),maxRetries:z.number().int().min(0).max(5)}),headers:z.record(z.string(),z.string()).optional()})),
  credentials:z.array(z.strictObject({reference:z.string(),sha256:z.string().regex(/^[a-f0-9]{64}$/),project_id:z.string().uuid(),role_id:z.string().min(1),expires_at:z.string().datetime(),revoked:z.boolean()})),
  paths:z.array(z.strictObject({name:z.string(),provider:z.string(),credential_ref:z.string(),project_id:z.string().uuid(),role_id:z.string().min(1),backend:z.enum(['in-process','external']),session_id:z.string().optional()})),
  inventory_complete:z.boolean(),
});
export const requiredDshPaths=['main','child','subagent','compaction','summary','resume','retry','tools','background','title'] as const;
/** Read-only inspection of an explicit deployment inventory, never a claim of OS isolation. */
export function dshMeteringPreflight(value:unknown,now=new Date().toISOString()){
  const parsed=MeteringManifestSchema.safeParse(value);if(!parsed.success)return {status:'REJECTED' as const,issues:['INVALID_OR_SECRET_BEARING_MANIFEST'],os_isolation:'NOT_IMPLEMENTED'};
  const c=parsed.data,issues:string[]=[];const u=new URL(c.proxy_url);
  if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.username||u.password||u.search||u.hash||u.pathname!=='/v1')issues.push('PROXY_MUST_BE_LOOPBACK');
  if(!c.inventory_complete)issues.push('INVENTORY_INCOMPLETE');
  const references=new Set<string>(),digests=new Set<string>();
  for(const credential of c.credentials){
    if(references.has(credential.reference)||digests.has(credential.sha256))issues.push('AMBIGUOUS_CREDENTIAL');
    references.add(credential.reference);digests.add(credential.sha256);
  }
  for(const p of Object.values(c.providers))if(p.baseURL!==c.proxy_url)issues.push('DIRECT_PROVIDER_ENDPOINT');
  for(const name of requiredDshPaths)if(!c.paths.some(p=>p.name===name))issues.push(`MISSING_PATH:${name}`);
  for(const p of c.paths){const provider=c.providers[p.provider],credential=c.credentials.find(k=>k.reference===p.credential_ref);
    if(!(requiredDshPaths as readonly string[]).includes(p.name))issues.push('UNKNOWN_PATH');
    if(!provider||provider.apiKeyEnv!==p.credential_ref)issues.push('UNMETERED_PROVIDER_OR_CREDENTIAL');
    if(p.backend!=='in-process')issues.push('EXTERNAL_SUBAGENT_UNCOVERED');
    if(!credential||credential.revoked||credential.expires_at<=now)issues.push('INVALID_CREDENTIAL');
    if(credential&&(credential.project_id!==p.project_id||credential.role_id!==p.role_id))issues.push('ATTRIBUTION_MISMATCH');
  }
  for(const name of Object.keys(c.providers))if(!c.paths.some(p=>p.provider===name))issues.push('UNUSED_UNAUDITED_PROVIDER');
  for(const p of Object.values(c.providers))if(Object.keys(p.headers??{}).some(k=>/authorization|api[-_]?key/i.test(k)))issues.push('INLINE_AUTH_HEADER');
  return {status:issues.length?'REJECTED' as const:'PASS' as const,issues:[...new Set(issues)],os_isolation:'NOT_IMPLEMENTED',scope:'SUPPLIED_APPLICATION_MANIFEST_ONLY'};
}
