import { ensure } from '../../domain/errors.js';
import { AgentHandoffContractSchema,HandoffConfigSchema,type AgentHandoffInput,type AgentHandoffContract,type RoleAction,type RoleScope } from '../../domain/role-context.js';
import type { ContextSourceService } from './sources.js';
import type { ContextAssembler } from './assembler.js';
import type { RolePermissionService } from '../roles/role-service.js';

/** Validates/persists contracts. It neither dispatches agents nor approves plans or results. */
export class HandoffService {
  constructor(readonly sources:ContextSourceService,readonly assembler:ContextAssembler,readonly permissions:RolePermissionService){}
  validate(raw:unknown, ownOperationId?:string):AgentHandoffInput {
    const input=HandoffConfigSchema.parse(raw),source=this.permissions.contract(input.source_role_contract_id),target=this.permissions.contract(input.target_role_contract_id);
    ensure(source.project_id===input.project_id&&target.project_id===input.project_id&&source.role_id===input.source_role&&target.role_id===input.target_role,'HANDOFF_ROLE_SCOPE','Role contract does not match handoff');
    const edge=`${source.role_type}:${target.role_type}`;
    const actions:Record<string,RoleAction>={'PROJECT_MANAGER:PLANNER':'REQUEST_ESCALATION','PLANNER:BUILDER':'PROPOSE_PLAN','BUILDER:REVIEWER':'SUBMIT_TASK_RESULT','REVIEWER:PROJECT_MANAGER':'REVIEW_MILESTONE','PROJECT_MANAGER:BUILDER':'REQUEST_REPLAN'};
    const action=actions[edge];ensure(action,'HANDOFF_EDGE','Role handoff is not supported');
    const pkg=this.sources.kernel.store.atomic(tx=>tx.get('context_package_records',input.context_package_id));
    const scope:RoleScope={project_id:input.project_id,plan_version_id:input.plan_version_id,task_id:input.task_id,attempt_id:input.attempt_id,execution_generation:input.execution_generation,workspace_alias:pkg.workspace_alias};
    this.sources.assertCurrent(scope);this.permissions.require({role_contract_id:source.id,action,scope});
    ensure(pkg.role_contract_id===target.id&&pkg.role_id===target.role_id,'HANDOFF_CONTEXT_ROLE','Package must belong to target role');
    this.assembler.validateCurrent(pkg.id,scope);
    const now=this.sources.kernel.runtime.now();ensure(input.deadline>now&&input.deadline<=pkg.expires_at,'HANDOFF_DEADLINE','Handoff requires a current context within deadline');
    for(const permission of input.permission_scope)this.permissions.require({role_contract_id:target.id,action:permission,scope});
    ensure(input.permission_scope.length>0,'HANDOFF_PERMISSION','Explicit target permission required');
    if(edge==='PLANNER:BUILDER'||edge==='PROJECT_MANAGER:BUILDER')ensure(input.permission_scope.includes('SUBMIT_TASK_RESULT'),'HANDOFF_PERMISSION','Builder result submission permission required');
    if(edge==='BUILDER:REVIEWER')ensure(input.permission_scope.includes('REVIEW_MILESTONE'),'HANDOFF_PERMISSION','Reviewer permission required');
    if(edge==='PROJECT_MANAGER:PLANNER'){
      ensure(source.escalation_policy.max_requests>0&&target.escalation_policy.max_requests>0&&input.escalation_reason&&source.escalation_policy.allowed_reasons.includes(input.escalation_reason)&&target.escalation_policy.allowed_reasons.includes(input.escalation_reason),'HANDOFF_ESCALATION','Explicit approved escalation reason required');
      ensure(pkg.included_context.some(c=>c.source_type==='INCIDENT'&&c.trust_level==='SYSTEM_OBSERVED'),'HANDOFF_INCIDENT','Planner escalation requires original incident facts');
    }
    if(edge!=='PROJECT_MANAGER:PLANNER')ensure(input.escalation_reason===null,'HANDOFF_ESCALATION','Unexpected escalation reason');
    if(edge==='PROJECT_MANAGER:BUILDER')ensure(pkg.included_context.some(c=>c.source_type==='INCIDENT'&&c.trust_level==='SYSTEM_OBSERVED'),'HANDOFF_INCIDENT','Routine repair requires current incident facts');
    if(edge==='REVIEWER:PROJECT_MANAGER')ensure(input.required_artifacts.length>0,'HANDOFF_REVIEW','Review handoff requires original review artifact');
    if(edge==='BUILDER:REVIEWER')ensure(input.required_artifacts.length>0,'HANDOFF_EVIDENCE','Reviewer needs original artifacts');
    for(const id of input.required_artifacts){
      const ref=pkg.included_context.find(c=>c.source_type==='EVIDENCE'&&c.source_reference.id===id);
      ensure(ref&&['SYSTEM_OBSERVED','USER_APPROVED'].includes(ref.trust_level),'HANDOFF_EVIDENCE','Required artifact must be included with trusted provenance');
      const evidence=this.sources.kernel.store.atomic(tx=>tx.get('evidence_records',id));
      ensure(evidence.projectId===input.project_id&&evidence.planVersionId===input.plan_version_id&&evidence.taskId===input.task_id&&evidence.attemptId===input.attempt_id&&evidence.verificationStatus==='VERIFIED','HANDOFF_ARTIFACT_SCOPE','Artifact scope or verification mismatch');
      if(edge==='REVIEWER:PROJECT_MANAGER')ensure(evidence.evidenceType==='REVIEW_REPORT','HANDOFF_REVIEW','Original Review Report evidence required');
      const resolved=this.sources.resolve(ref.context_id,scope);ensure(resolved.valid&&resolved.reference.content_hash===ref.content_hash,'HANDOFF_EVIDENCE','Required artifact is stale');
    }
    const task=this.sources.kernel.store.atomic(tx=>tx.repositories.tasks.get(input.task_id));
    ensure(task.spec.expectedOutputs.every(output=>input.expected_outputs.includes(output))&&task.spec.requiredChecks.every(check=>input.acceptance_conditions.includes(check)),'HANDOFF_CRITERIA','Approved task outputs and checks cannot be weakened');
    const account=this.sources.kernel.store.atomic(tx=>tx.get('budget_accounts',input.budget_scope.account_id));
    ensure(account.projectId===input.project_id&&input.budget_scope.max_cost<=account.hardLimit,'HANDOFF_BUDGET','Budget account or amount invalid');
    if(account.scope==='TASK')ensure(account.scopeId===input.task_id,'HANDOFF_BUDGET','Budget task mismatch');
    if(account.scope==='PLAN_VERSION')ensure(account.scopeId===input.plan_version_id,'HANDOFF_BUDGET','Budget plan mismatch');
    if(account.scope==='ATTEMPT')ensure(account.scopeId===input.attempt_id,'HANDOFF_BUDGET','Budget attempt mismatch');
    const balance=this.permissions.budget.balance(account.id);
    let ownHeld=0;
    if(ownOperationId)this.sources.kernel.store.atomic(tx=>{
      const op=tx.get('external_operations',ownOperationId);ensure(op.attemptId===input.attempt_id&&op.invocationId&&op.executionRoleId===target.role_id,'HANDOFF_BUDGET','Reservation does not belong to target invocation');
      const claim=tx.repositories.receipts.get(`role-invocation/${op.invocationId}`)?.result as {invocation?:{handoff_id?:string}}|undefined;
      ensure(claim?.invocation?.handoff_id===input.handoff_id,'HANDOFF_BUDGET','Reservation belongs to another handoff');
      if(op.reservationId){const held=tx.get('budget_reservations',op.reservationId);ensure(held.operationId===op.id&&held.status==='HELD'&&held.accountIds.includes(account.id)&&op.dispatchCount<=1&&['PREPARED','DISPATCHING'].includes(op.status),'HANDOFF_BUDGET','Own reservation is not a live send hold');ownHeld=held.amount;}
    });
    ensure((!balance.blocked||ownHeld>0&&balance.unknown===0&&balance.overrun===0&&balance.reservationOverruns===0)&&input.budget_scope.max_cost<=balance.available+ownHeld,'HANDOFF_BUDGET','Existing Budget balance denies handoff preflight');
    if(account.scope==='MODEL')ensure(target.model_routing_policy.allowed_profile_ids.includes(account.scopeId),'HANDOFF_BUDGET','Budget model mismatch');
    if(account.scope==='ROLE')ensure(account.scopeId===target.role_id,'HANDOFF_BUDGET','Budget role mismatch');
    if(target.budget_policy.max_invocation_cost!==null)ensure(input.budget_scope.max_cost<=target.budget_policy.max_invocation_cost,'HANDOFF_BUDGET','Role invocation ceiling exceeded');
    return input;
  }
  register(raw:unknown,key:string):AgentHandoffContract {
    const input=this.validate(raw),kernel=this.sources.kernel,hash=kernel.runtime.hash(input);
    return kernel.command('handoff-contract',key,input,AgentHandoffContractSchema,tx=>{
      const old=tx.list('handoff_contracts').find(h=>h.id===input.handoff_id||h.idempotency_key===input.idempotency_key);
      if(old){ensure(old.content_hash===hash,'HANDOFF_IDEMPOTENCY','Handoff identity reused with different content');return old;}
      const record=AgentHandoffContractSchema.parse({...kernel.meta(),id:input.handoff_id,...input,content_hash:hash});tx.insert('handoff_contracts',record);return record;
    });
  }
  get(id:string,projectId:string){return this.sources.kernel.store.atomic(tx=>{const h=tx.get('handoff_contracts',id);ensure(h.project_id===projectId,'HANDOFF_SCOPE','Handoff belongs to another project');return structuredClone(h);});}
}
