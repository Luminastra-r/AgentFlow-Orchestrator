import { ensure } from '../domain/errors.js';
import type { ModelUsage } from '../domain/model-gateway.js';
import type { ExecutionKernel } from './execution/kernel.js';
import type { EvidenceService } from './execution/evidence.js';
import type { BudgetService } from './execution/budget.js';
import type { OperationService } from './execution/operations.js';
import type { ModelProvider } from '../ports/model-provider.js';
export class ModelReconciliation {
  constructor(readonly kernel:ExecutionKernel,readonly evidence:EvidenceService,readonly budget:BudgetService,readonly operations:OperationService,readonly providers:readonly ModelProvider[]){}
  applyUsage(operationId:string,u:ModelUsage,key:string,source:'PROVIDER_CONFIRMATION'|'HUMAN_CONFIRMATION'='PROVIDER_CONFIRMATION'){
    const op=this.operations.get(operationId);
    ensure(op.reservationId&&u.usage_status==='REPORTED'&&['PROVIDER_RESPONSE','PROVIDER_USAGE_API'].includes(u.usage_source)&&u.input_tokens!==null&&u.output_tokens!==null&&u.cached_input_tokens!==null,'UNCONFIRMED_USAGE','Request-scoped final usage required');
    const usage={inputTokens:u.input_tokens,outputTokens:u.output_tokens,cachedTokens:u.cached_input_tokens};
    const e=this.evidence.recorder(source,'model-reconciliation').record({...(op.attemptId!==undefined?{attemptId:op.attemptId}:{projectId:op.projectId!}),operationId:op.id,evidenceType:'MODEL_USAGE_RECORD',content:{provider:op.provider,modelId:op.modelId,reservationId:op.reservationId,usage}},`${key}/evidence`);
    try{return {status:'SETTLED' as const,reservation:this.budget.settle(op.reservationId,usage,e.id,`${key}/settle`)};}
    catch(error){
      const settled=this.kernel.store.atomic(tx=>tx.get('budget_reservations',op.reservationId!).status==='SETTLED');if(!settled)throw error;
      this.kernel.store.atomic(tx=>{if(!tx.list('model_usage_conflicts').some(c=>c.sourceEvidenceId===e.id))tx.insert('model_usage_conflicts',{...this.kernel.meta(),operationId:op.id,sourceEvidenceId:e.id,reason:'Conflicting final usage; explicit append-only adjustment required'});});return {status:'CONFLICT' as const};
    }
  }
  async queryUsage(id:string,key:string){const op=this.operations.get(id),provider=this.providers.find(p=>p.id===op.provider);ensure(provider?.reconciliation&&op.externalOperationId,'QUERY_UNSUPPORTED','Provider has no request-scoped usage query');const usage=await provider.reconciliation.queryUsage(op.externalOperationId);ensure(usage,'USAGE_UNKNOWN','Provider usage remains unknown');return this.applyUsage(id,usage,key);}
}
