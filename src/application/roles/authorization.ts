import type { RolePermissionService } from './role-service.js';
import type { RoleAction, RoleScope } from '../../domain/role-context.js';

/** Authorizes a role's own action; sharing an execution anchor never shares its owner's grants. */
export class RoleInvocationAuthorization {
  constructor(readonly permissions:RolePermissionService){}
  require(roleContractId:string,scope:RoleScope){
    const role=this.permissions.require({role_contract_id:roleContractId,scope,action:'READ_PROJECT_CONTEXT'});
    const action:RoleAction={PROJECT_MANAGER:'REQUEST_REPLAN',PLANNER:'PROPOSE_PLAN',REVIEWER:'REVIEW_MILESTONE',BUILDER:'SUBMIT_TASK_RESULT'}[role.role_type] as RoleAction;
    return this.permissions.require({role_contract_id:roleContractId,scope,action});
  }
}
