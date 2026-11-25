import { RoleContractConfigSchema,RoleContractSchema,type RoleContractConfig } from '../../domain/role-context.js';
import { validateRoleEnvelope } from '../roles/role-service.js';
import { ProfileConfigSchema, ProfileSchema, CapabilitySchema, CapabilityName, type AgentProfile, type ProfileConfig, type AgentCapability } from '../../domain/agents/models.js';
import { ensure } from '../../domain/errors.js';
import type { AgentStore } from '../../ports/agent-store.js';
import type { AgentAdapter } from '../../ports/agent-adapter.js';
import type { Runtime } from '../../ports/unit-of-work.js';
export class AgentRegistry {
    private readonly adapters = new Map<string, AgentAdapter>();
    constructor(readonly store: AgentStore, readonly runtime: Runtime) { }
    async registerAdapter(adapter: AgentAdapter) {
        ensure(adapter.contractVersion === '1', 'ADAPTER_VERSION_MISMATCH', 'Unsupported Agent Adapter contract version');
        ensure(!this.adapters.has(adapter.id), 'DUPLICATE_ADAPTER', 'Agent adapter already registered');
        const capabilities = CapabilitySchema.array().parse(await adapter.initialize());
        ensure(new Set(capabilities.map(c => c.name)).size === CapabilityName.options.length && capabilities.some(c => c.name === 'session_creation') && capabilities.some(c => c.name === 'task_submission'), 'MISSING_CAPABILITY', 'Adapter omitted mandatory capability declarations');
        ensure(capabilities.every(c => /^1(?:\.\d+)*$/.test(c.version)), 'CAPABILITY_VERSION_MISMATCH', 'Unsupported capability schema version');
        this.adapters.set(adapter.id, adapter);
        return capabilities;
    }
    adapter(type: string) { const adapter = this.adapters.get(type); ensure(adapter, 'MISSING_ADAPTER', 'Agent adapter not registered'); return adapter; }
    registerProfile(input: ProfileConfig, key: string): AgentProfile {
        const config = ProfileConfigSchema.parse(input);
        this.check(config, this.adapter(config.adapterType).describeCapabilities());
        return this.store.atomic(tx => {
            const fingerprint = this.runtime.hash({ kind: 'agent-profile', config }), old = tx.repositories.receipts.get(key);
            if (old) {
                ensure(old.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Profile command changed');
                return ProfileSchema.parse(old.result);
            }
            for (const id of config.permissionScope.projectIds)
                tx.repositories.projects.get(id);
            const now = this.runtime.now(), profile = ProfileSchema.parse({ id: this.runtime.id(), rowVersion: 1, createdAt: now, updatedAt: now, ...config });
            tx.agentInsert('agent_profiles', profile);
            tx.repositories.receipts.insert({ key, fingerprint, result: profile });
            return profile;
        });
    }
    registerRoleContract(input:RoleContractConfig,key:string) {
        const config=RoleContractConfigSchema.parse(input);validateRoleEnvelope(config);
        if(config.execution_backend.kind==='AGENT_ADAPTER'){
            const profile=this.profile(config.execution_backend.agent_profile_id!);
            ensure(profile.permissionScope.projectIds.includes(config.project_id),'ROLE_PROFILE_SCOPE','Role project outside Agent Profile');
            const caps=this.adapter(profile.adapterType).describeCapabilities();
            ensure(config.required_capabilities.every(name=>caps.some(c=>c.name===name&&c.support==='SUPPORTED')),'ROLE_CAPABILITY_UNAVAILABLE','Role requires fully supported capability');
        }else ensure(config.required_capabilities.length===0,'ROLE_CAPABILITY_UNAVAILABLE','Gateway backend has no Agent capabilities');
        return this.store.atomic(tx=>{
            const hash=this.runtime.hash(config),fingerprint=this.runtime.hash({kind:'role-contract',config}),receipt=tx.repositories.receipts.get(key);
            if(receipt){ensure(receipt.fingerprint===fingerprint,'IDEMPOTENCY_CONFLICT','Role command changed');return RoleContractSchema.parse(receipt.result);}
            tx.repositories.projects.get(config.project_id);
            for(const id of config.permission_scope.task_ids)ensure(tx.repositories.tasks.get(id).projectId===config.project_id,'ROLE_SCOPE','Role task outside project');
            const versions=tx.list('role_contract_versions').filter(r=>r.role_id===config.role_id&&r.project_id===config.project_id).sort((a,b)=>a.role_version-b.role_version),previous=versions.at(-1);
            ensure(previous?config.previous_version_id===previous.id&&config.role_version===previous.role_version+1&&config.role_type===previous.role_type:config.previous_version_id===null&&config.role_version===1,'ROLE_VERSION_CONFLICT','Role version must extend latest immutable contract');
            const now=this.runtime.now(),role=RoleContractSchema.parse({...config,id:this.runtime.id(),rowVersion:1,createdAt:now,updatedAt:now,content_hash:hash});
            tx.insert('role_contract_versions',role);tx.repositories.receipts.insert({key,fingerprint,result:role});return role;
        });
    }
    roleContract(id:string){return this.store.atomic(tx=>{const role=tx.get('role_contract_versions',id),{id:recordId,rowVersion,createdAt,updatedAt,content_hash,...config}=role;ensure(this.runtime.hash(config)===content_hash,'ROLE_HASH_MISMATCH','Role Contract was altered');return role;});}
    roleContractVersions(role_id:string,project_id:string){return this.store.atomic(tx=>tx.list('role_contract_versions').filter(r=>r.role_id===role_id&&r.project_id===project_id).sort((a,b)=>a.role_version-b.role_version));}
    private check(profile: ProfileConfig, capabilities: readonly AgentCapability[]) {
        for (const required of profile.requiredCapabilities) {
            const c = capabilities.find(c => c.name === required);
            ensure(c && ['SUPPORTED', 'PARTIAL'].includes(c.support), 'CAPABILITY_UNAVAILABLE', `Required capability unavailable: ${required}`);
        }
    }
    profile(id: string) { return this.store.atomic(tx => { const p = tx.agentGet('agent_profiles', id); ensure(p.enabled, 'PROFILE_DISABLED', 'Agent profile disabled'); this.check(p, this.adapter(p.adapterType).describeCapabilities()); return p; }); }
}
