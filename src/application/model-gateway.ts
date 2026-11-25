import { requireRoleSendGuard } from './roles/send-authority.js';
import type { ExternalOperation } from '../domain/execution/models.js';
import type { ExecutionTransaction } from '../ports/execution-store.js';
import type { PermitRequest, SecurityExecutionPermit } from './security/permits.js';
import { ensure } from '../domain/errors.js';
import { ModelRequestSchema, type ModelEvent, type ModelRequest, type ModelResponse, type ModelProviderError } from '../domain/model-gateway.js';
import type { ModelProvider, ProviderRequest } from '../ports/model-provider.js';
import type { ModelJournal } from '../ports/model-journal.js';
import type { OperationAdapter, OperationResponse } from '../ports/operation-adapter.js';
import { ExecutionKernel } from './execution/kernel.js';
import type { EvidenceService } from './execution/evidence.js';
import { BudgetService } from './execution/budget.js';
import { OperationService } from './execution/operations.js';
import { ModelRegistry, type RouteConstraints } from './model-registry.js';
import { validateInvocationRole } from './execution/role-attribution.js';
import { priceUsage } from '../domain/execution/state-machines.js';

interface Job {request:ProviderRequest;stream:boolean;signal:AbortSignal;controller:AbortController;sink:(event:ModelEvent)=>Promise<void>;response?:ModelResponse;error?:ModelProviderError}
export class ModelGateway {
  readonly operations:OperationService;
  private readonly jobs=new Map<string,Job>();
  constructor(readonly kernel:ExecutionKernel,readonly evidence:EvidenceService,readonly budget:BudgetService,readonly registry:ModelRegistry,readonly providers:readonly ModelProvider[],readonly journal:ModelJournal){
    const bridges:OperationAdapter[]=providers.map(provider=>({id:`model/${provider.id}`,provider:provider.id,securityManagedSend:true,capabilities:{idempotentSubmit:false,query:true},
      submit:async r=>{
        const id=(r.payload as {request_id:string}).request_id,job=this.jobs.get(id);ensure(job,'NO_LIVE_REQUEST','No live request; reconcile instead of resend');
        const token=this.operations.get(r.operationId).dispatchToken;
        job.request.observe=(phase,id)=>this.operations.observe(r.operationId,token,phase,id);
        try {
          if(!provider.supportsSecurityBeforeSend)job.request.beforeSend?.();
          if(job.stream){for await(const event of provider.stream(job.request,job.signal)){if(event.type==='complete')job.response=event.response;else {if(event.type==='usage')evidence.recorder('PROVIDER_CONFIRMATION','model-stream').record({attemptId:job.request.attempt_id,operationId:r.operationId,evidenceType:'MODEL_USAGE_OBSERVED',content:{usage:event.usage}},`model/${id}/stream-usage`);await job.sink(event);}}}
          else job.response=await provider.invoke(job.request,job.signal);
          ensure(job.response,'NO_RESPONSE','Provider returned no completion');
          const response=job.response,u=response.usage;
          const record=evidence.recorder('PROVIDER_CONFIRMATION','model-gateway').record({attemptId:job.request.attempt_id,operationId:r.operationId,evidenceType:'MODEL_USAGE_NORMALIZED',content:{provider_id:provider.id,provider_request_id:response.provider_request_id,usage:u}},`model/${id}/normalized`);
          response.raw_response_evidence=record.id;
          if(job.request.invocation_id)evidence.recorder('PROVIDER_CONFIRMATION','role-model-response').record({attemptId:job.request.attempt_id,operationId:r.operationId,evidenceType:'ROLE_MODEL_RESPONSE',content:{invocation_id:job.request.invocation_id,operation_id:r.operationId,text:response.response_content}},`role-invocation/${job.request.invocation_id}/model-response`);
          journal.finish(id,response.provider_request_id,u,null);
          const usage=u.usage_source==='PROVIDER_RESPONSE'&&u.usage_status==='REPORTED'&&u.input_tokens!==null&&u.output_tokens!==null&&u.cached_input_tokens!==null?{inputTokens:u.input_tokens,outputTokens:u.output_tokens,cachedTokens:u.cached_input_tokens}:null;
          return {status:usage?'SUCCEEDED':'UNKNOWN',externalOperationId:response.provider_request_id,usage,detail:usage?'Provider completion with final usage':'Final usage incomplete; reservation retained'};
        }catch(e){job.error=provider.normalizeError(e);if(job.error.code==='CONFLICTING_USAGE'){
          const proof=evidence.recorder('PROVIDER_CONFIRMATION','model-stream').record({attemptId:job.request.attempt_id,operationId:r.operationId,evidenceType:'MODEL_USAGE_CONFLICT',content:{code:job.error.code}},`model/${id}/usage-conflict`);
          kernel.store.atomic(tx=>tx.insert('model_usage_conflicts',{...kernel.meta(),operationId:r.operationId,sourceEvidenceId:proof.id,reason:'Provider stream reported conflicting final usage'}));
        }const observedId=this.operations.get(r.operationId).externalOperationId;journal.finish(id,observedId,null,job.error.code);return {status:'UNKNOWN',externalOperationId:observedId,usage:null,detail:job.error.code} satisfies OperationResponse;}
      },
      query:async r=>{if(provider.reconciliation&&r.externalOperationId){const status=await provider.reconciliation.queryOperationStatus(r.externalOperationId);const u=await provider.reconciliation.queryUsage(r.externalOperationId);return {outcome:status==='SUCCEEDED'?'CONFIRMED_SUCCEEDED':status==='FAILED'?'CONFIRMED_FAILED':'STILL_UNKNOWN',externalOperationId:r.externalOperationId,usage:u?.usage_status==='REPORTED'&&u.input_tokens!==null&&u.output_tokens!==null&&u.cached_input_tokens!==null?{inputTokens:u.input_tokens,outputTokens:u.output_tokens,cachedTokens:u.cached_input_tokens}:null,detail:'Request-scoped provider reconciliation'};}const job=[...this.jobs.values()].find(j=>j.request.operation_id===r.operationId);return {outcome:job?.error&&!job.error.sent?'CONFIRMED_NOT_SENT':'MANUAL_REVIEW_REQUIRED',externalOperationId:r.externalOperationId,usage:null,detail:'No provider lookup/idempotency assumed; unsent proof only available during local validation'};},
      cancel:async()=>({isolated:false,detail:'Local abort does not confirm remote stop'}),
    }));
    this.operations=new OperationService(kernel,evidence,budget,bridges);
  }
  async invoke(input:ModelRequest,constraints:RouteConstraints={},signal?:AbortSignal){return this.execute(input,false,async()=>{},constraints,signal);}
  async cancel(operationId:string,remote=false){
    const op=this.operations.get(operationId),job=[...this.jobs.values()].find(j=>j.request.operation_id===operationId);
    const record=(node:string)=>this.kernel.store.atomic(tx=>{if(!tx.list('model_observations').some(o=>o.operationId===op.id&&o.node===node))tx.insert('model_observations',{...this.kernel.meta(),operationId:op.id,node,providerRequestId:op.externalOperationId,observedAt:this.kernel.runtime.now()});});
    job?.controller.abort();record('LOCAL_CANCEL');
    const provider=this.providers.find(p=>p.id===op.provider);
    if(!remote||!provider?.reconciliation||!op.externalOperationId)return {local:'ABORT_REQUESTED',remote:'UNSUPPORTED_OR_UNKNOWN'};
    record('CANCEL_REQUESTED');let outcome:string;try{outcome=await provider.reconciliation.cancelOperation(op.externalOperationId);}catch{outcome='UNKNOWN';}record(`CANCEL_${outcome}`);return {local:'ABORT_REQUESTED',remote:outcome};
  }
  async *stream(input:ModelRequest,constraints:RouteConstraints={},signal?:AbortSignal):AsyncGenerator<ModelEvent>{
    const controller=new AbortController();let slot:ModelEvent|undefined,ack:(()=>void)|undefined,wake:(()=>void)|undefined,done=false,error:unknown;
    const combined=signal?AbortSignal.any([controller.signal,signal]):controller.signal;
    const running=this.execute(input,true,async event=>{if(combined.aborted)throw Error('Cancelled');slot=event;wake?.();await new Promise<void>(resolve=>{const abort=()=>resolve();ack=()=>{combined.removeEventListener('abort',abort);resolve();};combined.addEventListener('abort',abort,{once:true});});},constraints,combined)
      .then(response=>{if(!combined.aborted){slot={type:'complete',response};}}).catch(e=>{error=e;}).finally(()=>{done=true;wake?.();});
    try{while(!done||slot){if(slot){const event=slot;slot=undefined;yield event;ack?.();ack=undefined;}else await new Promise<void>(resolve=>{wake=resolve;});}if(error){yield {type:'error',code:'MODEL_CALL_UNKNOWN'};throw error;}}
    finally{controller.abort();ack?.();await running;}
  }
  prepareIn(tx:ExecutionTransaction,input:ModelRequest,constraints:RouteConstraints={},stream=false):ExternalOperation {
    const scopedKernel=new ExecutionKernel({atomic:body=>body(tx)},this.kernel.runtime);
    const scopedBudget=new BudgetService(scopedKernel,this.evidence);
    const r=ModelRequestSchema.parse(input),key=`model/${r.request_id}`;
    const grant=r.invocation_id?validateInvocationRole(tx,r.invocation_id,r.attempt_id):null;
    const routingConstraints={...constraints};
    if(grant){
      ensure(r.invocation_id===r.request_id,'INVOCATION_REQUEST_ID','A Role invocation owns one exact model request identity');
      ensure(grant.executionRoleId===r.role_id&&grant.role.execution_backend.kind==='MODEL_GATEWAY','ROLE_OPERATION_DENIED','Model request must use the actual authorized Role backend');
      const configured=this.registry.routes.find(route=>route.role_id===r.role_id&&route.project_id===r.project_id)??this.registry.routes.find(route=>route.role_id===r.role_id&&!route.project_id);
      ensure(configured?.policy===grant.role.model_routing_policy.policy,'ROLE_ROUTE_MISMATCH','Operation route must preserve the current Role policy');
      routingConstraints.allowed_profiles=grant.role.model_routing_policy.allowed_profile_ids.filter(id=>!constraints.allowed_profiles||constraints.allowed_profiles.includes(id));
    }

    const estimate=(p:ReturnType<ModelRegistry['resolve']>['profile'])=>priceUsage(scopedBudget.pricing(p.provider_id,p.provider_model_id),{inputTokens:r.estimated_input_tokens,outputTokens:r.max_output_tokens,cachedTokens:0});
    const hasImages=r.messages.some(m=>Array.isArray(m.content)&&m.content.some(c=>c.type==='image'));
    const route=this.registry.resolve(r.role_id,r.project_id,r.model_profile_id,{...routingConstraints,estimate,required_capabilities:[...(constraints.required_capabilities??[]),...(hasImages?['images' as const]:[]),...(stream?['streaming' as const]:[]),...(r.response_format==='json_object'?['json_object' as const]:[])]}),p=route.profile;
    const provider=this.providers.find(a=>a.id===p.provider_id);ensure(provider&&provider.protocol===p.api_protocol,'PROVIDER_UNAVAILABLE','Provider/protocol missing');
    ensure(!hasImages||provider.getCapabilities().images,'UNSUPPORTED_IMAGES','Provider has not declared image support');
    ensure(!stream||provider.getCapabilities().streaming,'UNSUPPORTED_STREAM','Provider has no streaming support');
    ensure(r.timeout<=p.timeout_policy.max_ms,'TIMEOUT_POLICY','Request exceeds timeout policy');
    const price=scopedBudget.pricing(p.provider_id,p.provider_model_id);
    ensure((price.pricingProfileId??price.pricingVersion)===p.pricing_profile_id,'PRICING_PROFILE_MISMATCH','Price snapshot does not belong to selected pricing profile');
    const requestHash=this.kernel.runtime.hash(r);
    const payload={request_id:r.request_id,request_hash:requestHash,model_profile_id:p.model_profile_id};
    const scopedOperations=new OperationService(scopedKernel,this.evidence,scopedBudget,[this.operations.adapter(p.provider_id)]);
      const a=tx.get('task_attempts',r.attempt_id);ensure(a.projectId===r.project_id&&a.planVersionId===r.plan_version_id&&a.taskId===r.task_id&&(r.invocation_id!==undefined||a.assignedRole===r.role_id),'ATTRIBUTION_MISMATCH','Request attribution does not match Attempt');
      const op=scopedOperations.prepare({attemptId:a.id,operationType:'MODEL_INVOCATION',provider:p.provider_id,modelId:p.provider_model_id,idempotencyKey:r.idempotency_key??r.request_id,payload,paid:true,pricingSnapshotId:price.id,maxDispatches:1,...(r.invocation_id?{invocationId:r.invocation_id}:{})},`${key}/prepare`);
      ensure((op.executionRoleId??a.assignedRole)===r.role_id,'ATTRIBUTION_MISMATCH','Actual operation role differs from request');
      const reserved=scopedBudget.reserve(op.id,{inputTokens:r.estimated_input_tokens,outputTokens:r.max_output_tokens,cachedTokens:price.cachedInputPrice>price.inputPrice?r.estimated_input_tokens:0},`${key}/reserve`);ensure(reserved.allowed,'BUDGET_EXCEEDED','Budget reservation rejected');
      this.journal.insert({session_id:r.session_id??null,request_id:r.request_id,operation_id:op.id,project_id:r.project_id,plan_version_id:r.plan_version_id,task_id:r.task_id,attempt_id:r.attempt_id,role_id:r.role_id,provider_id:p.provider_id,model_profile_id:p.model_profile_id,model_id:p.provider_model_id,pricing_snapshot_id:price.id,request_hash:requestHash,provider_request_id:null,usage:null,error_code:null,created_at:this.kernel.runtime.now(),fallback:route.fallback,reduced_confidence:route.reduced_confidence});
      return op;
  }
  async sendPrepared(input:ModelRequest,operationId:string,constraints:RouteConstraints={}) { return this.sendPreparedInternal(input,operationId,false,async()=>{},constraints); }
  private async execute(input:ModelRequest,stream:boolean,sink:(event:ModelEvent)=>Promise<void>,constraints:RouteConstraints,signal?:AbortSignal):Promise<ModelResponse>{
    const r=ModelRequestSchema.parse(input);
    ensure(!this.journal.list().some(c=>c.request_id===r.request_id),'REQUEST_ALREADY_EXISTS','Existing call must be inspected/reconciled; it is never resent');
    const op=this.kernel.store.atomic(tx=>this.prepareIn(tx,r,constraints,stream));
    return this.sendPreparedInternal(r,op.id,stream,sink,constraints,signal);
  }
  private async sendPreparedInternal(input:ModelRequest,operationId:string,stream:boolean,sink:(event:ModelEvent)=>Promise<void>,constraints:RouteConstraints,signal?:AbortSignal):Promise<ModelResponse>{
    const r=ModelRequestSchema.parse(input),key=`model/${r.request_id}`,op=this.operations.get(operationId);
    if(op.invocationId)requireRoleSendGuard(constraints.credential_guard,op.invocationId,op.id);
    const call=this.journal.list().find(c=>c.request_id===r.request_id);
    ensure(call&&call.operation_id===operationId&&call.request_hash===this.kernel.runtime.hash(r),'PREPARED_REQUEST_MISMATCH','Prepared request identity changed');
    ensure(op.status==='PREPARED'&&op.dispatchCount===0&&op.dispatchStartedAt===null,'UNSAFE_DISPATCH','Only never-sent prepared operations may resume');
    if(op.invocationId){
      this.kernel.store.atomic(tx=>{const grant=validateInvocationRole(tx,op.invocationId!,r.attempt_id),intent=tx.repositories.receipts.get(`role-invocation/${op.invocationId}/dispatch-intent`);ensure(grant.executionRoleId===r.role_id&&intent&&typeof intent.result==='object'&&intent.result!==null&&'request_hash' in intent.result&&intent.result.request_hash===this.kernel.runtime.hash(r),'PREPARED_REQUEST_MISMATCH','Prepared Role dispatch must match its immutable invocation intent');});
    }
    const p=this.registry.profiles.find(p=>p.model_profile_id===call.model_profile_id);
    ensure(p&&p.enabled,'PROVIDER_UNAVAILABLE','Prepared profile unavailable');
    const provider=this.providers.find(pv=>pv.id===p.provider_id);ensure(provider,'PROVIDER_UNAVAILABLE','Prepared Provider unavailable');
    const requestHash=this.kernel.runtime.hash(r),payload={request_id:r.request_id,request_hash:requestHash,model_profile_id:p.model_profile_id};
    const permitInput:PermitRequest={project_id:r.project_id,task_id:r.task_id,attempt_id:r.attempt_id,operation_id:op.id,provider_id:p.provider_id,model_profile_id:p.model_profile_id,gateway_credential_id:r.gateway_credential_id??'trusted-host',request_fingerprint:requestHash,model_routing_version:this.kernel.runtime.hash({profiles:this.registry.profiles,routes:this.registry.routes}),transport_fenced:provider.supportsSecurityBeforeSend===true,transport_fingerprint:provider.securityContext?.().fingerprint??'UNKNOWN',destination_origin:provider.securityContext?.().origin??null};
    const authority=this.kernel.store.permits;ensure(authority,'SECURITY_PERMIT_AUTHORITY_REQUIRED','Gateway requires security permit authority');
    let permit:SecurityExecutionPermit|undefined=op.invocationId?undefined:authority.issue(permitInput);
    const prepareSend=op.invocationId?()=>{ensure(authority.issueInTransaction,'SECURITY_PERMIT_AUTHORITY_REQUIRED','Atomic dispatch requires transaction-bound permit issuance');permit=authority.issueInTransaction(permitInput);}:undefined;
    const beforeSend=()=>{constraints.credential_guard?.();ensure(permit,'SECURITY_PERMIT_AUTHORITY_REQUIRED','Dispatch must have issued its Permit');authority.consume(permit.permit_id,{...permitInput,transport_fingerprint:provider.securityContext?.().fingerprint??'UNKNOWN',destination_origin:provider.securityContext?.().origin??null,request_fingerprint:this.kernel.runtime.hash(r),model_routing_version:this.kernel.runtime.hash({profiles:this.registry.profiles,routes:this.registry.routes})});};
    const controller=new AbortController();
    const job:Job={request:{...r,operation_id:op.id,provider_id:p.provider_id,requested_model:p.provider_model_id,beforeSend},stream,controller,signal:signal?AbortSignal.any([signal,controller.signal]):controller.signal,sink};this.jobs.set(r.request_id,job);
    try {
      await this.operations.dispatch(op.id,payload,`${key}/dispatch`,r.timeout+10000,prepareSend);
      if(job.error&&!job.error.sent){await this.operations.reconcile(op.id,`${key}/unsent`);this.operations.cancelPrepared(op.id,`${key}/cancel`);}
      if(job.error)throw job.error;ensure(job.response,'RESULT_UNKNOWN','Model call outcome unknown');return job.response;
    }finally{this.jobs.delete(r.request_id);}
  }
}
