import { z } from 'zod';
import { DomainEventSchema, Id, Text, type DomainEvent } from '../../domain/models.js';
import { defaultRetry } from '../../domain/event/engine.js';
import { HandoffConfigSchema } from '../../domain/role-context.js';
import { ensure,DomainError } from '../../domain/errors.js';
import type { HandoffService } from './handoff.js';
import type { RoleInvocationService, RoleInvocationInput } from '../roles/invocation.js';
import type { AgentOrchestrator } from '../agents/orchestrator.js';
import type { EventConsumer, ConsumerContext } from '../events/consumer.js';

export type HandoffDeliveryOptions = Pick<RoleInvocationInput, 'dispatch_protocol'|'estimated_cost'|'source_authorization_reference'|'model_profile_id'|'reason'|'deferrable'|'earliest_start_at'|'max_output_tokens'|'timeout_ms'> & {source_invocation_id?:string};
const ReadyBody = z.object({ handoff_id: Id, options: z.json() });

/** Delivery is an association and observations over the original Operation, never a new FSM. */
export class HandoffDeliveryService {
  constructor(readonly handoffs:HandoffService,readonly invocations:RoleInvocationService,readonly agents?:AgentOrchestrator) {}
  invocationId(handoffId:string):string {
    Id.parse(handoffId);
    const h=this.handoffs.sources.kernel.runtime.hash({kind:'handoff-invocation',handoffId});
    return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
  }
  private config(id:string,projectId:string) {
    const h=this.handoffs.get(id,projectId);
    return HandoffConfigSchema.parse(Object.fromEntries(Object.keys(HandoffConfigSchema.shape).map(k=>[k,h[k as keyof typeof h]])));
  }
  private event(id:string,projectId:string,type:string,key:string,options?:HandoffDeliveryOptions):DomainEvent {
    const h=this.handoffs.get(id,projectId),kernel=this.handoffs.sources.kernel;
    ensure(h.attempt_id,'HANDOFF_ATTEMPT','Execution delivery requires a current Attempt');
    return kernel.command('handoff-delivery-event',key,{id,projectId,type,options:options??null},DomainEventSchema,tx=>{
      const a=tx.get('task_attempts',h.attempt_id!),task=tx.repositories.tasks.get(h.task_id),now=kernel.runtime.now();
      const e=DomainEventSchema.parse({id:kernel.runtime.id(),eventType:type,aggregateType:'task',aggregateId:h.task_id,projectId,runId:task.runId,planVersionId:h.plan_version_id,
        aggregateSequence:tx.repositories.events.nextSequence(h.task_id),payload:{kind:'external',producer:'handoff-service',messageId:id,body:{handoff_id:id,attempt_id:a.id,execution_generation:h.execution_generation,invocation_id:this.invocationId(id),...(options?{options}: {})}},
        occurredAt:now,recordedAt:now,idempotencyKey:key,schemaVersion:1,producerId:'agentflow-core',correlationId:a.id,causationId:null});
      tx.repositories.events.append(e);return e;
    });
  }
  request(id:string,projectId:string,options:HandoffDeliveryOptions,key:string):DomainEvent {
    this.handoffs.validate(this.config(id,projectId));
    return this.event(id,projectId,'handoff.requested',key,options);
  }
  async dispatch(id:string,projectId:string,options:HandoffDeliveryOptions,key:string) {
    Text.parse(key);
    // This stable identity ignores caller delivery keys, including after a process restart.
    const invocation_id=this.invocationId(id),h=this.config(id,projectId);
    const {source_invocation_id,...invokeOptions}=options;
    if(source_invocation_id){
      const source=this.invocations.get(source_invocation_id,projectId),scope=source.invocation.scope;
      ensure(source.operation?.status==='SUCCEEDED'&&source.receipt!==null,'HANDOFF_SOURCE_INCOMPLETE','Source invocation must have a confirmed result before handing off');
      const sourceRole=this.handoffs.sources.kernel.store.atomic(tx=>tx.get('role_contract_versions',source.invocation.role_contract_id));
      ensure(sourceRole.id===h.source_role_contract_id&&scope.task_id===h.task_id&&scope.plan_version_id===h.plan_version_id&&scope.attempt_id===h.attempt_id&&scope.execution_generation===h.execution_generation,'HANDOFF_SOURCE_INVOCATION','Source Invocation must own the declared handoff source scope');
      const kernel=this.handoffs.sources.kernel;
      kernel.command('handoff-execution-link',`handoff-execution-link/${id}`,{handoff_id:id,source_invocation_id,target_invocation_id:invocation_id},z.json(),()=>({handoff_id:id,source_invocation_id,target_invocation_id:invocation_id,source_attempt_id:scope.attempt_id,target_attempt_id:h.attempt_id,project_id:projectId,task_id:h.task_id,plan_version_id:h.plan_version_id,execution_generation:h.execution_generation,context_package_id:h.context_package_id}));
    }
    this.event(id,projectId,'handoff.delivery_observed',`handoff-observation/${id}/${key}`);
    const pkg=this.handoffs.sources.kernel.store.atomic(tx=>tx.get('context_package_records',h.context_package_id));
    ensure(h.attempt_id,'HANDOFF_ATTEMPT','Execution delivery requires an Attempt');
    const input:RoleInvocationInput={...invokeOptions,invocation_id,handoff_id:id,scope:{project_id:projectId,task_id:h.task_id,plan_version_id:h.plan_version_id,attempt_id:h.attempt_id,execution_generation:h.execution_generation,workspace_alias:pkg.workspace_alias},
      role_contract_id:h.target_role_contract_id,context_package_id:h.context_package_id,budget_account_id:h.budget_scope.account_id,deadline:h.deadline};
    ensure(options.estimated_cost<=h.budget_scope.max_cost,'HANDOFF_BUDGET','Invocation estimate exceeds approved handoff budget');
    const result=await this.invocations.invoke(input,`handoff/${id}/invoke`);
    if(!('deferred' in result)&&result.operation&&result.operation.dispatchCount>0)
      this.event(id,projectId,'handoff.dispatched',`handoff/${id}/dispatched`);
    return result;
  }
  query(id:string,projectId:string) {
    const h=this.handoffs.get(id,projectId),view=this.invocations.get(this.invocationId(id),projectId),d=view.dispatch;
    const observations=d&&this.agents?this.agents.store.atomic(tx=>tx.agentList('agent_event_receipts').filter(r=>r.observation.dispatchId===d.id&&r.observation.ordering==='LOCAL_RECEIVE_ORDER')):[];
    const op=view.operation;
    const facts=this.handoffs.sources.kernel.store.atomic(tx=>({
      link:tx.repositories.receipts.get(`handoff-execution-link/${id}`)?.result??null,
      gates:tx.list('execution_gate_results').filter(g=>g.attemptId===h.attempt_id),
      current:h.attempt_id?this.handoffs.sources.kernel.active(tx,tx.get('task_attempts',h.attempt_id)):false,
    }));
    return {handoff:h,...view,execution_link:facts.link,source_attempt_id:h.attempt_id,target_attempt_id:view.invocation.scope.attempt_id,
      request_sent:!!op&&op.dispatchCount>0,transport_acknowledged:op?.acknowledgedAt!==null&&op?.acknowledgedAt!==undefined,
      target_accepted:observations.some(r=>r.observation.eventType==='AGENT_TASK_ACCEPTED'),agent_started:observations.some(r=>r.observation.eventType==='AGENT_TASK_STARTED'),
      completion_claim:d?.result?.status==='COMPLETION_CLAIM',acceptance_results:facts.gates,current_generation:facts.current,
      remote_query_supported:d?false:null,limitation:d?'ACP prompt observations do not provide an independent remote task or billing query':null};
  }
  async reconcile(id:string,projectId:string,key:string) {
    const result=await this.invocations.reconcile(this.invocationId(id),projectId,`handoff/${id}/${key}`);
    this.event(id,projectId,'handoff.reconciled',`handoff/${id}/reconciled/${key}`);return result;
  }
  cancel(id:string,projectId:string,key:string) { return this.invocations.cancel(this.invocationId(id),projectId,`handoff/${id}/${key}`); }
  recover() { return this.invocations.recover(); }
  checkpoint(id:string,projectId:string) { return this.invocations.checkpoint(this.invocationId(id),projectId); }
  consumer(enqueue:(source:DomainEvent,context:ConsumerContext)=>DomainEvent):EventConsumer {
    return {spec:{name:'handoff-delivery',version:'1',eventTypes:['handoff.requested'],ordered:true,retry:defaultRetry},handle:(event,context)=>{
      ensure(event.payload.kind==='external','HANDOFF_EVENT','Expected handoff delivery event');ReadyBody.parse(event.payload.body);
      const ready=enqueue(event,context);return {outcome:'APPLIED',detail:`Handoff work queued as ${ready.id}`};
    }};
  }
  /** Called outside the EventEngine consumer transaction. Stable Invocation claims fence all replay. */
  async pump() {
    const kernel=this.handoffs.sources.kernel,events=kernel.store.atomic(tx=>tx.repositories.events.list().filter(e=>e.eventType==='handoff.ready'));
    let count=0;
    for(const e of events) {
      if(kernel.store.atomic(tx=>!!tx.repositories.receipts.get(`handoff-ready/${e.id}`)))continue;
      ensure(e.payload.kind==='external','HANDOFF_EVENT','Expected ready event');const body=ReadyBody.parse(e.payload.body);
      try {
        const result=await this.dispatch(body.handoff_id,e.projectId,body.options as HandoffDeliveryOptions,`event/${e.id}`);
        if('deferred' in result)continue;
        kernel.command('handoff-ready',`handoff-ready/${e.id}`,{event_id:e.id},z.json(),()=>({outcome:'OBSERVED'}));
      } catch(error) {
        // Consume this delivery without changing any uncertain external Operation.
        // A new explicit delivery can recheck preflight, never blindly replay a claimed request.
        const reason=error instanceof DomainError?error.code:'UNEXPECTED_DELIVERY_ERROR';
        kernel.command('handoff-ready-refused',`handoff-ready/${e.id}`,{event_id:e.id},z.json(),tx=>{
          const h=tx.get('handoff_contracts',body.handoff_id);
          if(h.attempt_id)kernel.emit(tx,tx.get('task_attempts',h.attempt_id),'handoff.delivery_refused',h.id,'handoff-delivery','REFUSED',reason);
          return {outcome:'REFUSED',reason};
        });
      }
      count++;
    }
    return count;
  }
}
