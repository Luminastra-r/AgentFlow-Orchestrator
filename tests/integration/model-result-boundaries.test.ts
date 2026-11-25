import test from 'node:test';
import assert from 'node:assert/strict';
import { crossRoleModelFixture } from '../fixtures/cross-role-model-helpers.js';
import { RoleContractConfigSchema,type ModelProfile } from '../../src/index.js';

test('PREPARED recovery rejects a model removed from the current route even when its Role still allows that profile',async t=>{
 const f=await crossRoleModelFixture(t);const old=f.roles[0]!,config=RoleContractConfigSchema.parse(Object.fromEntries(Object.keys(RoleContractConfigSchema.shape).map(key=>[key,old[key as keyof typeof old]])));
 (f.models.profiles as ModelProfile[]).push({...f.models.profiles[0]!,model_profile_id:'p2'});
 const role=f.registry.registerRoleContract({...config,role_version:2,previous_version_id:old.id,model_routing_policy:{...config.model_routing_policy,allowed_profile_ids:['p','p2']}},'two-profiles');
 const pkg=f.assembler.assemble({role_contract_id:role.id,scope:f.scope,token_budget:50000,required_context_ids:[],optional_context_ids:[]},'route-package');const input={...f.input(1),role_contract_id:role.id,context_package_id:pkg.id,reason:undefined};const {reason,...withoutReason}=input;void reason;
 const send=f.gateway.sendPrepared.bind(f.gateway);f.gateway.sendPrepared=async()=>{throw Error('Fault before send');};await assert.rejects(f.invocations.invoke(withoutReason,'prepare'),/Fault/);f.gateway.sendPrepared=send;
 f.models.routes.find(r=>r.role_id==='pm')!.model_profile_id='p2';
 await assert.rejects(f.invocations.continuePrepared(input.invocation_id,f.project.id),/route is no longer current/);assert.equal(f.calls(),0);assert.equal(f.invocations.get(input.invocation_id,f.project.id).operation?.status,'PREPARED');
});
