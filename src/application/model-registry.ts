import { ensure } from '../domain/errors.js';
import type { ModelCapabilities, ModelProfile, RoleRoute } from '../domain/model-gateway.js';

export interface RouteConstraints {
  credential_guard?:()=>void;allowed_profiles?:string[]; required_capabilities?:(keyof ModelCapabilities)[]; unavailable_providers?:string[]; max_cost?:number; estimate?:(profile:ModelProfile)=>number; confirmed_fallback?:boolean}
export class ModelRegistry {
  readonly profiles:readonly ModelProfile[]; readonly routes:readonly RoleRoute[];
  constructor(profiles:readonly ModelProfile[],routes:readonly RoleRoute[]) {
    ensure(new Set(profiles.map(p=>p.model_profile_id)).size===profiles.length,'DUPLICATE_PROFILE','Duplicate model profile');
    for(const p of profiles) ensure(p.provider_model_id.length>0 && p.timeout_policy.max_ms>0 && p.retry_policy.max_attempts>=1,'INVALID_PROFILE','Invalid profile');
    this.profiles=structuredClone(profiles);this.routes=structuredClone(routes);
  }
  resolve(role:string,project:string,requested:string|undefined,c:RouteConstraints={}) {
    const route=this.routes.find(r=>r.role_id===role&&r.project_id===project)??this.routes.find(r=>r.role_id===role&&!r.project_id);
    ensure(route,'NO_ROUTE','No role route configured');
    const primary=requested??route.model_profile_id;
    ensure(primary===route.model_profile_id||(route.fallback.allowed&&route.fallback.profiles.includes(primary)),'ROUTE_DENIED','Profile outside approved role route');
    const candidates=[primary,...(route.policy==='FIXED_MODEL'?[]:route.fallback.allowed?route.fallback.profiles.filter(p=>p!==primary):[])];
    let profiles=candidates.map(id=>this.profiles.find(p=>p.model_profile_id===id)).filter((p):p is ModelProfile=>!!p&&p.enabled&&(!c.allowed_profiles||c.allowed_profiles.includes(p.model_profile_id))&& !c.unavailable_providers?.includes(p.provider_id) && (c.required_capabilities??[]).every(k=>p.capabilities[k]) && (c.max_cost===undefined || (!!c.estimate&&c.estimate(p)<=c.max_cost)));
    if(route.policy==='COST_FIRST'&&c.estimate)profiles.sort((a,b)=>c.estimate!(a)-c.estimate!(b));
    if(route.policy==='QUALITY_FIRST')profiles.sort((a,b)=>b.quality_rank-a.quality_rank);
    const profile=profiles[0];ensure(profile,'NO_ELIGIBLE_MODEL','No eligible model');
    const fallback=profile.model_profile_id!==route.model_profile_id;
    ensure(!fallback||!route.fallback.requires_confirmation||c.confirmed_fallback,'FALLBACK_CONFIRMATION_REQUIRED','Fallback requires confirmation');
    return {profile:structuredClone(profile),fallback,reduced_confidence:fallback&&route.fallback.reduced_confidence};
  }
}
