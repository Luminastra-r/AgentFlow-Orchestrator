import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SkillWorkflowPolicy, type SkillWorkflow, type SkillCheckInput } from '../../src/application/workflow/skill-policy.js';
import type { RolePermissionService } from '../../src/application/roles/role-service.js';
import type { ContextAssembler } from '../../src/application/context/assembler.js';
import { roleContextFixture } from '../fixtures/role-context-helpers.js';

test('skill policy pins bytes, enforces role, context, permission and invocation restrictions', t => {
 const dir=mkdtempSync(join(tmpdir(),'af-skill-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'SKILL.md'), content='---\nname: review\ndisable-model-invocation: true\n---\nReview';writeFileSync(file,content);
 const policy:SkillWorkflow={skill_id:'review',source:'local',version:'v1',content_hash:createHash('sha256').update(content).digest('hex'),local_path:file,supported_roles:['REVIEWER'],actions:['REVIEW_MILESTONE'],tools:[],input_contract:['task'],output_contract:['review'],evidence_requirements:['review'],approval_requirement:null,model_invocation:'DISABLED'};
 const permissions={require:(x:{action:string})=>{if(x.action==='MODIFY_SOURCE_CODE')throw Error('denied');return {id:'role',role_type:'REVIEWER'};}} as unknown as RolePermissionService;
 const assembler={validateCurrent:()=>({role_contract_id:'role'})} as unknown as ContextAssembler;
 let trusted:SkillWorkflow|null=policy;
 const service=new SkillWorkflowPolicy(permissions,assembler,()=>false,()=>trusted), input={policy,role_contract_id:'role',scope:{} as SkillCheckInput['scope'],context_package_id:'ctx',invocation:'USER' as const};
 assert.equal(service.check(input).status,'ALLOWED');
 assert.equal(new SkillWorkflowPolicy(permissions,assembler).check(input).status,'DENIED');
 assert.equal(service.check({...input,policy:{...policy,actions:[]}}).status,'DENIED');
 assert.equal(service.check({...input,invocation:'MODEL'}).status,'DENIED');
 assert.equal(service.check({...input,policy:{...policy,model_invocation:'ALLOWED'}}).status,'DENIED');
 trusted={...policy,actions:['MODIFY_SOURCE_CODE']};assert.equal(service.check({...input,policy:trusted}).status,'DENIED');
 trusted={...policy,approval_requirement:'approved-spec'};assert.equal(service.check({...input,policy:trusted}).status,'DENIED');
 assert.equal(service.check(input).status,'DENIED'); // Cannot omit the trusted approval.
 trusted={...policy,local_path:join(dir,'missing')};assert.equal(service.check({...input,policy:trusted}).status,'MISSING');
 trusted=policy;
 writeFileSync(file,content+' changed');assert.equal(service.check(input).status,'DENIED');
});

test('real role permission and context prevent skill privilege escalation and policy substitution', t => {
 const f=roleContextFixture(t), pkg=f.assemble('REVIEWER');
 const content='---\nname: review\n---\nReview',file=join(f.directory,'skill-review.md');writeFileSync(file,content);
 const policy:SkillWorkflow={skill_id:'review',source:'fixture',version:'v1',content_hash:createHash('sha256').update(content).digest('hex'),local_path:file,supported_roles:['REVIEWER'],actions:['REVIEW_MILESTONE'],tools:[],input_contract:['task'],output_contract:['review'],evidence_requirements:['review'],approval_requirement:'spec-approval',model_invocation:'ALLOWED'};
 let approved=policy;
 const service=new SkillWorkflowPolicy(f.permissions,f.assembler,()=>false,()=>approved);
 const input={policy,role_contract_id:f.roles.REVIEWER.id,scope:f.scope,context_package_id:pkg.id,invocation:'MODEL' as const};
 assert.equal(service.check(input).status,'DENIED');
 assert.match(service.check(input).reasons[0]!,/Approval required/);
 assert.match(service.check({...input,policy:{...policy,approval_requirement:null}}).reasons[0]!,/Policy not approved/);
 const serviceWithApproval=new SkillWorkflowPolicy(f.permissions,f.assembler,()=>true,()=>approved);
 assert.equal(serviceWithApproval.check(input).status,'ALLOWED');
 approved={...policy,actions:['MODIFY_SOURCE_CODE']};
 const escalation=serviceWithApproval.check({...input,policy:approved,paths:{MODIFY_SOURCE_CODE:join(f.directory,'source.ts')}});
 assert.equal(escalation.status,'DENIED');assert.match(escalation.reasons[0]!,/denied/i);
 approved=policy;
 assert.equal(serviceWithApproval.check({...input,role_contract_id:f.roles.PLANNER.id}).status,'DENIED');
 f.evidence.revoke(f.e.id);
 assert.equal(serviceWithApproval.check(input).status,'DENIED');
});
