import test from 'node:test';
import assert from 'node:assert/strict';
import { crossRoleModelFixture } from '../fixtures/cross-role-model-helpers.js';
import { HandoffDeliveryService,RoleContractConfigSchema } from '../../src/index.js';

test('30/160/759 missing-model incident reaches actual Planner through PM handoff without approving or replaying work',async t=>{
 const f=await crossRoleModelFixture(t),attemptId=f.scope.attempt_id;
 const observed=f.evidence.recorder('SYSTEM_VERIFICATION','protocol-fingerprint-checker').record({attemptId,operationId:null,evidenceType:'PROTOCOL_FINGERPRINT',content:{files:30,segments:160,fragments:759,actual_model_calls:0,expected_plan_hash:f.version.contentHash,received_plan_hash:'f'.repeat(64),scope:'FAKE_ONLY'}},'mismatch');f.evidence.verify(observed.id);
 const refused=f.gate.submit(attemptId,'All 30 files complete and tests passed','thirty-claim');assert.notEqual(refused.status,'ACCEPTED');
 const incident=f.gate.incidents(attemptId).at(-1)!;assert.equal(incident.actualOperations.MODEL_INVOCATION,0);
 const base={context_type:'EXECUTION' as const,project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:attemptId,execution_generation:1,source_version:'1',sensitivity_level:'PROJECT' as const,expires_at:null,authored_content:null};
 const source=f.sources.register({...base,source_type:'INCIDENT',source_reference:{table:'incident_contexts',id:incident.id}},'incident-source');
 const fact=f.sources.register({...base,context_type:'EVIDENCE',source_type:'EVIDENCE',source_reference:{table:'evidence_records',id:observed.id}},'protocol-source');
 const previous=f.roles[1]!,config=RoleContractConfigSchema.parse(Object.fromEntries(Object.keys(RoleContractConfigSchema.shape).map(key=>[key,previous[key as keyof typeof previous]])));
 const planner=f.registry.registerRoleContract({...config,role_version:2,previous_version_id:previous.id,context_policy:{...config.context_policy,optional_types:[...config.context_policy.optional_types,'INCIDENT']}},'planner-incident-version');
 const pkg=f.assembler.assemble({role_contract_id:planner.id,scope:f.scope,token_budget:50000,required_context_ids:[source.id,fact.id],optional_context_ids:[]},'incident-planner-package');
 const pmInput=f.input(0);await f.invocations.invoke(pmInput,'pm-consult');
 const handoff=f.handoffs.register({handoff_id:f.clock.id(),project_id:f.project.id,source_role:'pm',target_role:'planner',source_role_contract_id:f.roles[0]!.id,target_role_contract_id:planner.id,task_id:f.task.id,attempt_id:attemptId,plan_version_id:f.version.id,execution_generation:1,context_package_id:pkg.id,required_artifacts:[],expected_outputs:f.task.spec.expectedOutputs,acceptance_conditions:f.task.spec.requiredChecks,budget_scope:{account_id:f.account.id,max_cost:90000},permission_scope:['PROPOSE_PLAN'],deadline:new Date(Date.parse(f.clock.now())+60000).toISOString(),idempotency_key:'thirty-escalation',escalation_reason:'HUMAN_REQUEST',handoff_status:'VALIDATED'},'handoff');
 const delivery=new HandoffDeliveryService(f.handoffs,f.invocations);
 const options={dispatch_protocol:'ATOMIC_V1' as const,source_invocation_id:pmInput.invocation_id,estimated_cost:90000,source_authorization_reference:f.version.id,reason:'HUMAN_REQUEST' as const,max_output_tokens:10,timeout_ms:1000};
 const result=await delivery.dispatch(handoff.id,f.project.id,options,'dispatch');assert.equal(result.operation?.status,'SUCCEEDED');assert.equal(result.operation?.executionRoleId,'planner');
 await delivery.dispatch(handoff.id,f.project.id,options,'repeat');assert.equal(f.calls(),2);
 const wire=JSON.stringify(f.lastBody());assert.ok(wire.includes(incident.id));assert.ok(wire.includes(observed.id));assert.ok(wire.includes('759'));
 assert.equal(f.core.currentVersion(f.plan.id)?.id,f.version.id);assert.notEqual(f.core.getTask(f.task.id).status,'COMPLETED');assert.equal(f.attempts.get(attemptId).assignedRole,'builder');
});
