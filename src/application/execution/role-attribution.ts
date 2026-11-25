import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import type { ExternalOperation, TaskAttempt } from '../../domain/execution/models.js';
import { RoleScopeSchema } from '../../domain/role-context.js';

/** Resolve authorization from durable identity, never from an arbitrary request role. */
export function validateInvocationRole(tx:ExecutionTransaction,invocationId:string,attemptId:string){
  const receipt=tx.repositories.receipts.get(`role-invocation/${invocationId}`);
  ensure(receipt,'INVOCATION_REQUIRED','Durable invocation claim required');
  const {invocation:i}=z.object({invocation:z.object({invocation_id:z.uuid(),role_contract_id:z.uuid(),context_package_id:z.uuid(),scope:RoleScopeSchema,dispatch_protocol:z.literal('ATOMIC_V1').optional()})}).parse(receipt.result);
  const a=tx.get('task_attempts',attemptId),role=tx.get('role_contract_versions',i.role_contract_id),pkg=tx.get('context_package_records',i.context_package_id);
  ensure(i.invocation_id===invocationId&&i.scope.attempt_id===a.id&&i.scope.project_id===a.projectId&&i.scope.task_id===a.taskId&&i.scope.plan_version_id===a.planVersionId&&i.scope.execution_generation===a.executionGeneration,'ROLE_OPERATION_SCOPE','Invocation differs from execution owner');
  ensure(role.project_id===a.projectId&&role.permission_scope.task_ids.includes(a.taskId)&&pkg.role_contract_id===role.id&&pkg.attempt_id===a.id&&pkg.task_id===a.taskId&&pkg.plan_version_id===a.planVersionId&&pkg.execution_generation===a.executionGeneration,'ROLE_OPERATION_SCOPE','Role Context scope mismatch');
  ensure(tx.list('role_contract_versions').filter(r=>r.project_id===role.project_id&&r.role_id===role.role_id).at(-1)?.id===role.id,'STALE_ROLE_CONTRACT','Operation requires current Role version');
  ensure(role.allowed_actions.includes('READ_PROJECT_CONTEXT')&&!role.forbidden_actions.includes('READ_PROJECT_CONTEXT'),'ROLE_OPERATION_DENIED','Role Context access denied');
  ensure(i.dispatch_protocol==='ATOMIC_V1'||a.assignedRole===role.role_id,'ROLE_OPERATION_DENIED','Legacy invocation cannot delegate its Attempt');
  if(role.execution_backend.kind==='AGENT_ADAPTER')ensure(role.role_type==='BUILDER'&&a.assignedRole===role.role_id,'ROLE_OPERATION_DENIED','Agent execution requires Builder ownership');
  return {executionRoleId:role.role_id,roleContractId:role.id,invocationId,role};
}

export function operationRoleId(op:Pick<ExternalOperation,'executionRoleId'|'roleContractId'|'invocationId'|'attemptId'>,attempt?:Pick<TaskAttempt,'assignedRole'>):string {
  if(op.attemptId===undefined) {
    // Project-scoped planning work is attributed to a role key, not to a
    // fabricated Attempt or Role invocation.
    ensure(op.executionRoleId&&!op.roleContractId&&!op.invocationId,'ROLE_OPERATION_IDENTITY','Project operation requires a role key only');
    return op.executionRoleId;
  }
  ensure(attempt,'ROLE_OPERATION_IDENTITY','Task operation requires its Attempt');
  if(op.executionRoleId||op.roleContractId||op.invocationId)ensure(op.executionRoleId&&op.roleContractId&&op.invocationId,'ROLE_OPERATION_IDENTITY','Incomplete role attribution');
  return op.executionRoleId??attempt.assignedRole;
}
