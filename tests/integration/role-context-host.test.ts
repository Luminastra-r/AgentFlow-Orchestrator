import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { defaultRoleContractConfig,type RoleContractConfig,type RoleScope,type ContextSourceConfig } from '../../src/index.js';
import { executionFixture } from '../fixtures/execution-helpers.js';
import { secureRuntime } from '../fixtures/runtime-hardening-helpers.js';
import { setup as modelSetup } from '../fixtures/model-helpers.js';

test('actual host binds Role Context and Handoff to original registry security evidence and budget',async t=>{
  const f=await modelSetup(t),s=secureRuntime(f),h=s.host;try{
    assert.equal(h.assembly().verification_status,'VERIFIED');assert.equal(h.roleService.registry,h.agentRegistry);assert.equal(h.roleService.budget,h.budget);
    assert.equal(h.contextSources.kernel,h.kernel);assert.equal(h.contextSources.evidence,h.evidence);assert.equal(h.contextAssembler.permissions,h.roleService);assert.equal(h.handoffContracts.assembler,h.contextAssembler);
    const request=f.request(),attempt=f.attempts.get(request.attempt_id),scope:RoleScope={project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:attempt.id,execution_generation:attempt.executionGeneration,workspace_alias:null};
    const role=h.agentRegistry.registerRoleContract(defaultRoleContractConfig('BUILDER',{project_id:f.project.id,role_id:'builder',permission_scope:{task_ids:[f.task.id],workspace_aliases:[],read_roots:[f.directory],write_roots:[f.directory]},model_routing_policy:{policy:'FIXED_MODEL',allowed_profile_ids:['p'],requires_escalation_reason:false}}),'host-builder');
    assert.ok(h.roleService.check({role_contract_id:role.id,scope,action:'READ_PROJECT_CONTEXT'}).allowed);
    const before=f.db.prepare('SELECT COUNT(*) n FROM budget_ledger_entries').get()?.n;
    const decision=h.roleService.authorizeModel({role_contract_id:role.id,scope,budget_account_id:f.account.id,estimated_cost:100});assert.equal(decision.invocation_started,false);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM budget_ledger_entries').get()?.n,before);assert.equal(f.calls(),0);
    s.service.invalidate(f.project.id,'POLICY_CHANGED');assert.equal(h.roleService.check({role_contract_id:role.id,scope,action:'READ_PROJECT_CONTEXT'}).allowed,false);
    h.graph.mode='AGENT_EXECUTION';assert.equal(h.assembly().verification_status,'BLOCKED');assert.ok(h.assembly().missing_components.includes('contextManagement'));
  }finally{await h.shutdown();}
});

test('TEST_ONLY 30 file incident context escalates without model calls and isolates old v2 from v3',async t=>{
  const f=executionFixture(t,{model:true,files:30});
  const v2=f.core.createVersion(f.plan.id,f.version.id,f.version.snapshot,'v2');f.core.approveVersion(v2.id,1,v2.contentHash,'owner','approve-v2');f.core.activateVersion(v2.id,f.version.id,'activate-v2');f.core.refreshReadiness(v2.id,'ready-v2');
  const task=f.core.tasks(v2.id)[0]!,a=await f.agent.begin(task.id,'begin-v2');
  f.adapter.scenario='HANDOFF_MISMATCH';const op=f.operations.prepare({attemptId:a.id,operationType:'MODEL_INVOCATION',provider:f.adapter.provider,modelId:'fake-model',idempotencyKey:'mismatch',payload:{protocol_version:2},paid:true,pricingSnapshotId:f.price.id},'prepare-mismatch');
  f.budget.reserve(op.id,{inputTokens:120,outputTokens:30,cachedTokens:0},'reserve-mismatch');await f.operations.dispatch(op.id,{protocol_version:2},'send-mismatch');await f.operations.reconcile(op.id,'reconcile-mismatch');f.operations.cancelPrepared(op.id,'cancel-confirmed-not-sent');
  const mismatch=f.evidence.recorder('SYSTEM_VERIFICATION','test-only-handoff-validator').record({attemptId:a.id,operationId:op.id,evidenceType:'HANDOFF_VALIDATION',content:{expected_version:3,actual_version:2,expected_fingerprint:f.clock.hash({protocol_version:3}),observed_fingerprint:op.requestFingerprint,compatible:false,error:'fingerprint mismatch'}},'observed-mismatch');f.evidence.verify(mismatch.id);
  const rejected=f.gate.submit(a.id,'all 30 files complete','claim-v2');assert.notEqual(rejected.status,'ACCEPTED');const incident=f.gate.incidents(a.id).at(-1)!;
  assert.equal(incident.expectedOperations.MODEL_INVOCATION,30);assert.equal(incident.actualOperations.MODEL_INVOCATION,0);assert.ok(incident.agentSelfReport.length>0);
  assert.ok(incident.observedExecutionFacts.includes(mismatch.id));assert.equal(f.operations.get(op.id).status,'CANCELLED');
  const s=secureRuntime(f),h=s.host;s.policy.roles=['pm','planner','builder','reviewer'];for(const destination of s.policy.destinations)destination.allowed_roles=[...s.policy.roles];assert.equal(s.refresh().assessment_status,'PASS');try{
    const scope:RoleScope={project_id:f.project.id,plan_version_id:v2.id,task_id:task.id,attempt_id:a.id,execution_generation:a.executionGeneration,workspace_alias:null};
    const base={context_type:'PROJECT' as const,project_id:f.project.id,plan_version_id:null,task_id:null,attempt_id:null,execution_generation:null,source_version:'1',sensitivity_level:'PROJECT' as const,expires_at:null};
    h.contextSources.publishApproved({...base,source_type:'USER_REQUIREMENT',source_reference:{table:'AUTHORED',id:'original-goal'},authored_content:{requirements:v2.snapshot.requirements,files:30,segments:160,fragments:759}},'original-goal');
    h.contextSources.publishApproved({...base,source_type:'SECURITY_POLICY',source_reference:{table:'AUTHORED',id:'security'},authored_content:{gate_required:true,plan_approval_required:true,real_llm_forbidden:true}},'context-security');
    const observe=(s:RoleScope,type:ContextSourceConfig['source_type'],table:ContextSourceConfig['source_reference']['table'],id:string)=>{const {workspace_alias,...binding}=s;return h.contextSources.register({...base,...binding,context_type:type==='PLAN_VERSION'?'PLAN':type==='EVIDENCE'?'EVIDENCE':'EXECUTION',source_type:type,source_reference:{table,id},authored_content:null},randomUUID());};
    // workspace belongs to the package permission scope, not the source record.
    const ref=(type:ContextSourceConfig['source_type'],table:ContextSourceConfig['source_reference']['table'],id:string)=>{const {workspace_alias,...binding}=scope;return h.contextSources.register({...base,...binding,context_type:type==='PLAN_VERSION'?'PLAN':type==='EVIDENCE'?'EVIDENCE':'EXECUTION',source_type:type,source_reference:{table,id},authored_content:null},randomUUID());};
    ref('PLAN_VERSION','plan_versions',v2.id);ref('TASK','tasks',task.id);ref('ATTEMPT','task_attempts',a.id);const operationRef=ref('OPERATION','external_operations',op.id),incidentRef=ref('INCIDENT','incident_contexts',incident.id);
    const self=ref('EVIDENCE','evidence_records',incident.agentSelfReport[0]!),mismatchRef=ref('EVIDENCE','evidence_records',mismatch.id);
    const register=(type:RoleContractConfig['role_type'],taskId:string,previous?:ReturnType<typeof h.agentRegistry.roleContract>)=>h.agentRegistry.registerRoleContract(defaultRoleContractConfig(type,{project_id:f.project.id,role_id:{PROJECT_MANAGER:'pm',PLANNER:'planner',BUILDER:'builder',REVIEWER:'reviewer'}[type],permission_scope:{task_ids:[taskId],workspace_aliases:[],read_roots:[f.directory],write_roots:type==='BUILDER'?[f.directory]:[]},model_routing_policy:{policy:['PLANNER','REVIEWER'].includes(type)?'QUALITY_FIRST':'COST_FIRST',allowed_profile_ids:['fixture-profile'],requires_escalation_reason:['PLANNER','REVIEWER'].includes(type)},context_policy:{required_types:[],optional_types:['INCIDENT','OPERATION','ATTEMPT','EVIDENCE'],max_tokens:100000,sensitivity_ceiling:'PROJECT'},...(previous?{previous_version_id:previous.id,role_version:previous.role_version+1}:{})}),randomUUID());
    const pm=register('PROJECT_MANAGER',task.id),planner=register('PLANNER',task.id),builder=register('BUILDER',task.id);
    const assemble=(roleId:string,extra:string[]=[])=>h.contextAssembler.assemble({role_contract_id:roleId,scope,token_budget:100000,required_context_ids:[],optional_context_ids:extra},randomUUID());
    const pmPackage=assemble(pm.id,[self.id]);assert.equal(pmPackage.required_context_status,'COMPLETE');assert.ok(pmPackage.included_context.some(c=>c.context_id===operationRef.id));assert.equal(pmPackage.included_context.find(c=>c.context_id===self.id)?.trust_level,'AGENT_REPORTED');
    const plannerPackage=assemble(planner.id,[incidentRef.id,operationRef.id,mismatchRef.id]);assert.equal(plannerPackage.required_context_status,'COMPLETE');assert.match(JSON.stringify(plannerPackage),/fingerprint mismatch/);
    const handoff=h.handoffContracts.register({handoff_id:randomUUID(),project_id:f.project.id,source_role:pm.role_id,target_role:planner.role_id,source_role_contract_id:pm.id,target_role_contract_id:planner.id,task_id:task.id,attempt_id:a.id,plan_version_id:v2.id,execution_generation:a.executionGeneration,context_package_id:plannerPackage.id,escalation_reason:'COMPLEX_INCIDENT',required_artifacts:[],expected_outputs:[...task.spec.expectedOutputs],acceptance_conditions:[...task.spec.requiredChecks],deadline:new Date(Date.parse(f.clock.now())+60000).toISOString(),budget_scope:{account_id:f.account.id,max_cost:0},permission_scope:['READ_PROJECT_CONTEXT'],handoff_status:'VALIDATED',idempotency_key:'pm-to-planner'},'pm-to-planner');assert.equal(handoff.handoff_status,'VALIDATED');
    assert.equal(h.roleService.check({role_contract_id:planner.id,action:'APPROVE_PLAN',scope}).allowed,false);const oldBuilderPackage=assemble(builder.id);
    const v3=f.core.createVersion(f.plan.id,v2.id,v2.snapshot,'v3');assert.equal(v3.status,'DRAFT');assert.equal(f.core.currentVersion(f.plan.id)?.id,v2.id);
    await f.agent.isolate(a,'isolate-v2');f.core.approveVersion(v3.id,1,v3.contentHash,'owner','approve-v3');f.core.activateVersion(v3.id,v2.id,'activate-v3');f.core.refreshReadiness(v3.id,'ready-v3');
    f.adapter.scenario='NORMAL';const newTask=f.core.tasks(v3.id)[0]!,next=await f.agent.begin(newTask.id,'begin-v3'),nextScope={...scope,plan_version_id:v3.id,task_id:newTask.id,attempt_id:next.id,execution_generation:next.executionGeneration};
    assert.throws(()=>h.contextAssembler.validateCurrent(oldBuilderPackage.id,scope));assert.equal(h.contextAssembler.get(oldBuilderPackage.id,scope,{historical:true}).plan_version_id,v2.id);
    assert.equal(h.roleService.check({role_contract_id:builder.id,action:'MODIFY_SOURCE_CODE',scope,path:f.directory}).allowed,false);
    assert.throws(()=>observe(nextScope,'EVIDENCE','evidence_records',incident.agentSelfReport[0]!),/owner mismatch/);
    const {workspace_alias,...nextBinding}=nextScope;for(const [type,table,id] of [['PLAN_VERSION','plan_versions',v3.id],['TASK','tasks',newTask.id],['ATTEMPT','task_attempts',next.id]] as const)h.contextSources.register({...base,...nextBinding,context_type:type==='PLAN_VERSION'?'PLAN':'EXECUTION',source_type:type,source_reference:{table,id},authored_content:null},randomUUID());
    const proof=f.evidence.recorder('SYSTEM_VERIFICATION','test-only-checker').record({attemptId:next.id,operationId:null,evidenceType:'TEST_REPORT',content:{scope:'TEST_ONLY',actual_model_calls:0}},'v3-test-evidence');f.evidence.verify(proof.id);
    h.contextSources.register({...base,...nextBinding,context_type:'EVIDENCE',source_type:'EVIDENCE',source_reference:{table:'evidence_records',id:proof.id},authored_content:null},'v3-proof-source');
    const reviewer=register('REVIEWER',newTask.id),reviewPackage=h.contextAssembler.assemble({role_contract_id:reviewer.id,scope:nextScope,token_budget:100000,required_context_ids:[],optional_context_ids:[],required_evidence_ids:[proof.id]},'review-v3');
    assert.equal(reviewPackage.required_context_status,'COMPLETE');assert.ok(reviewPackage.included_context.some(c=>c.source_reference.id===proof.id));assert.equal(f.operations.list().filter(o=>o.operationType==='MODEL_INVOCATION'&&o.status==='SUCCEEDED').length,0);
    assert.notEqual(f.core.getTask(newTask.id).status,'COMPLETED');
  }finally{await h.shutdown();}
});
