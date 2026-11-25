import { randomUUID,createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Core } from '../core.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { AttemptService } from '../execution/attempts.js';
import type { BudgetService } from '../execution/budget.js';
import type { ExecutionGate } from '../execution/gate.js';
import type { EventEngine } from '../events/engine.js';
import type { EventWorker } from '../events/worker.js';
import type { ConsumerRegistry,EventConsumer } from '../events/consumer.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import type { UnattendedRuntimeAuthority } from '../security/unattended.js';
import type { UnattendedLauncher } from '../security/unattended-launcher.js';
import type { ModelRegistry } from '../model-registry.js';
import type { ModelGateway } from '../model-gateway.js';
import type { ModelMeteringProxy } from '../../infrastructure/adapters/model-metering-proxy.js';
import type { RuntimeHealthMonitor,HealthProbe } from './health-monitor.js';
import type { RuntimeMonitorWorker } from './monitor-worker.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { AgentOrchestrator } from '../agents/orchestrator.js';
import type { AgentAdapter,JsonRpcPeer } from '../../ports/agent-adapter.js';
import type { CompletenessStatus } from '../../domain/security/runtime-completeness.js';
import { getProbeTarget } from './probe-bindings.js';
import { HttpModelProvider } from '../../infrastructure/adapters/model-provider.js';
import { isHealthControlConsumer } from '../security/health-control-authority.js';
import type { RolePermissionService } from '../roles/role-service.js';
import type { ContextSourceService } from '../context/sources.js';
import type { ContextAssembler } from '../context/assembler.js';
import type { HandoffService } from '../context/handoff.js';

import type { RoleInvocationService } from '../roles/invocation.js';
import type { HandoffDeliveryService } from '../context/delivery.js';
import type { RoleExecutionEvidenceService } from '../roles/execution-evidence.js';
export interface RuntimeHostComponents {
  handoffWorker?:import('../context/worker.js').HandoffWorker;crossRoleResults?:import('../roles/result-sets.js').CrossRoleResultSets;
  roleInvocations:RoleInvocationService;handoffDelivery:HandoffDeliveryService;roleExecutionEvidence:RoleExecutionEvidenceService;
  core:Core;db:DatabaseSync;kernel:ExecutionKernel;evidence:EvidenceService;attempts:AttemptService;budget:BudgetService;
  executionGate:ExecutionGate;eventEngine:EventEngine;eventWorker:EventWorker;consumerRegistry:ConsumerRegistry;
  security:RuntimeSecurity;contractAuthority:UnattendedRuntimeAuthority;launcher:UnattendedLauncher;
  modelRegistry:ModelRegistry;modelGateway:ModelGateway;proxy:ModelMeteringProxy;
  configurationResolver:object;packageResolver:object;pluginValidator:object;processDiscovery:object;
  healthMonitor:RuntimeHealthMonitor;monitorWorker:RuntimeMonitorWorker;credentialResolver:object;
  driftMonitor:object;agentRegistry:AgentRegistry;agentOrchestrator:AgentOrchestrator;acpClient:JsonRpcPeer;
  agentAdapter:AgentAdapter;contextManagement:object;
  roleService:RolePermissionService;contextSources:ContextSourceService;contextAssembler:ContextAssembler;handoffContracts:HandoffService;
}
export interface RuntimeHostGraph {
  hostInstanceId:string;projectId:string;runtimeProfileId:string;mode:'MODEL_ONLY'|'AGENT_EXECUTION';scope:'FAKE_HOST'|'CONTROLLED_HOST';
  /** Explicitly authorized real-DSH canary scope; absent means real execution is unverified. */
  liveExecution?:{verification_status:'VERIFIED'|'BLOCKED';authorization_id:string;authorization_digest:string;mode:'READ_ONLY'|'CONTROLLED_WRITE';expires_at:string;max_live_calls:number;authorization_source:'EXPLICIT_HOST_OPTION'};
  components:Partial<RuntimeHostComponents>;healthConsumer?:EventConsumer;recoveryHooks:readonly (()=>void)[];
  probeBindings:readonly {probe:HealthProbe;target:object}[];revokedComponents?:readonly string[];
}
export interface HostAssemblyProof {
  execution_verification:'MODEL_ONLY'|'AGENT_EXECUTION_FAKE_VERIFIED'|'AGENT_EXECUTION_LIVE_VERIFIED'|'AGENT_EXECUTION_REAL_NOT_VERIFIED'|'AGENT_EXECUTION_NOT_VERIFIED';
  id:string;host_instance_id:string;project_id:string;runtime_profile_id:string;assembly_manifest_version:1;
  registered_components:{component_id:string;instance_id:string}[];missing_components:string[];optional_missing_components:string[];
  duplicate_components:string[];unresolved_dependencies:string[];capability_mismatches:string[];
  probe_registration_status:CompletenessStatus;recovery_registration_status:CompletenessStatus;
  gateway_coverage_status:CompletenessStatus;security_gate_status:CompletenessStatus;
  assembly_fingerprint:string;verification_status:CompletenessStatus;verified_at:string;
  scope:'FAKE_HOST'|'CONTROLLED_HOST';allowed_boundaries:'MODEL_ONLY'|'AGENT_EXECUTION';
}
const identities=new WeakMap<object,string>();
function identity(value:object){let id=identities.get(value);if(!id){id=randomUUID();identities.set(value,id);}return id;}
function method(value:unknown,name:string){return !!value&&(typeof value==='object'||typeof value==='function')&&typeof Reflect.get(value,name)==='function';}
function database(value:unknown):unknown {if(!method(value,'databaseBinding'))return undefined;return Reflect.get(value as object,'databaseBinding').call(value);}
const requiredModel:(keyof RuntimeHostComponents)[]=['core','db','kernel','evidence','attempts','budget','executionGate','eventEngine','eventWorker','consumerRegistry','security','contractAuthority','launcher','modelRegistry','modelGateway','proxy','configurationResolver','packageResolver','pluginValidator','processDiscovery','healthMonitor','monitorWorker','credentialResolver','agentRegistry','roleService','contextSources','contextAssembler','handoffContracts'];
const requiredAgent:(keyof RuntimeHostComponents)[]=['agentRegistry','agentOrchestrator','acpClient','agentAdapter','contextManagement','roleInvocations','handoffDelivery','roleExecutionEvidence'];

/** Verifies an already constructed object graph. Serialized claims cannot construct or verify a host. */
export class HostAssemblyVerifier {
  verify(graph:RuntimeHostGraph,now=new Date().toISOString()):HostAssemblyProof {
    const c=graph.components,missing:string[]=[],duplicates:string[]=[],unresolved:string[]=[],mismatches:string[]=[],facts:unknown[]=[];
    const required=[...requiredModel,...(graph.mode==='AGENT_EXECUTION'?requiredAgent:[])];
    for(const name of required)if(!c[name]||(graph.revokedComponents??[]).includes(name))missing.push(name);
    const relation=(name:string,actual:unknown,expected:unknown)=>{facts.push([name,actual&&typeof actual==='object'?identity(actual):String(actual),expected&&typeof expected==='object'?identity(expected):String(expected)]);if(actual===undefined||expected===undefined||actual!==expected)unresolved.push(name);};
    if(c.core&&c.db)relation('core.database',database(c.core),c.db);
    if(c.kernel&&c.db)relation('execution.database',database(c.kernel.store),c.db);
    if(c.eventEngine&&c.db)relation('event.database',database(c.eventEngine.store),c.db);
    if(c.security&&c.db)relation('security.database',c.security.db,c.db);
    for(const [name,value] of [['evidence',c.evidence],['attempts',c.attempts],['budget',c.budget],['executionGate',c.executionGate]] as const)if(value)relation(`${name}.kernel`,value.kernel,c.kernel);
    if(c.budget)relation('budget.evidence',c.budget.evidence,c.evidence);
    if(c.attempts)relation('attempts.evidence',c.attempts.evidence,c.evidence);
    if(c.executionGate){relation('executionGate.evidence',c.executionGate.evidence,c.evidence);relation('executionGate.attempts',c.executionGate.attempts,c.attempts);}
    if(c.eventEngine)relation('event.registry',c.eventEngine.registry,c.consumerRegistry);
    if(c.eventWorker)relation('worker.engine',c.eventWorker.engine,c.eventEngine);
    if(c.contractAuthority)relation('contract.security',c.contractAuthority.security,c.security);
    if(c.agentRegistry&&c.db)relation('roles.registry.database',database(c.agentRegistry.store),c.db);
    if(c.roleService){relation('roles.registry',c.roleService.registry,c.agentRegistry);relation('roles.routing',c.roleService.modelRegistry,c.modelRegistry);relation('roles.security',c.roleService.security,c.security);relation('roles.budget',c.roleService.budget,c.budget);}
    if(c.contextSources){relation('context.kernel',c.contextSources.kernel,c.kernel);relation('context.evidence',c.contextSources.evidence,c.evidence);}
    if(c.contextAssembler){relation('context.sources',c.contextAssembler.sources,c.contextSources);relation('context.permissions',c.contextAssembler.permissions,c.roleService);}
    if(c.handoffContracts){relation('handoff.sources',c.handoffContracts.sources,c.contextSources);relation('handoff.assembler',c.handoffContracts.assembler,c.contextAssembler);relation('handoff.permissions',c.handoffContracts.permissions,c.roleService);}
    if(c.launcher){relation('launcher.authority',c.launcher.authority,c.contractAuthority);relation('launcher.core',c.launcher.core,c.core);relation('launcher.worker',c.launcher.worker,c.eventWorker);}
    if(c.modelGateway){const g=c.modelGateway;relation('gateway.kernel',g.kernel,c.kernel);relation('gateway.evidence',g.evidence,c.evidence);relation('gateway.budget',g.budget,c.budget);relation('gateway.routing',g.registry,c.modelRegistry);relation('gateway.journal.database',database(g.journal),c.db);
      relation('gateway.operations.kernel',g.operations.kernel,c.kernel);relation('gateway.operations.evidence',g.operations.evidence,c.evidence);relation('gateway.operations.budget',g.operations.budget,c.budget);
      const ids=new Set<string>();for(const p of g.providers){if(ids.has(p.id))duplicates.push(`provider/${p.id}`);ids.add(p.id);const security=p.securityContext?.();facts.push(['provider',identity(p),p.id,p.protocol,p.supportsSecurityBeforeSend,security]);if(p.supportsSecurityBeforeSend!==true||!security?.origin||!security.fingerprint)mismatches.push(`provider/${p.id}/transport-fence`);if(!(p instanceof HttpModelProvider)||p.invoke!==HttpModelProvider.prototype.invoke||p.stream!==HttpModelProvider.prototype.stream)mismatches.push(`provider/${p.id}/unverified-transport-implementation`);}
      for(const p of g.providers){const resolver=typeof c.credentialResolver==='function'?c.credentialResolver:c.credentialResolver&&Reflect.get(c.credentialResolver,'resolve');if(p instanceof HttpModelProvider)relation(`provider/${p.id}/credential-resolver`,p.credentialResolverBinding(),resolver);else unresolved.push(`provider/${p.id}/credential-resolver`);}
      if(!g.providers.length)missing.push('modelProvider');
      for(const profile of g.registry.profiles)if(profile.enabled&&!ids.has(profile.provider_id))unresolved.push(`profile/${profile.model_profile_id}/provider`);
      for(const route of g.registry.routes)if(!g.registry.profiles.some(p=>p.enabled&&p.model_profile_id===route.model_profile_id))unresolved.push(`role/${route.role_id}/model-profile`);
      if(!g.kernel.store.permits||!method(g.kernel.store.permits,'issue')||!method(g.kernel.store.permits,'consume')||!method(g.kernel.store.permits,'assertDispatchPath'))missing.push('securityPermitAuthority');
      if(!method(g.journal,'insert')||!method(g.journal,'finish'))missing.push('usageRecorder');
    }
    if(c.proxy){relation('proxy.gateway',c.proxy.gateway,c.modelGateway);facts.push(['proxy.credentials',c.proxy.credentialMapping().fingerprint]);}
    for(const [name,value,requiredMethod] of [['configurationResolver',c.configurationResolver,'resolve'],['packageResolver',c.packageResolver,'resolve'],['pluginValidator',c.pluginValidator,'validate'],['processDiscovery',c.processDiscovery,'discover']] as const)if(value&&!method(value,requiredMethod))mismatches.push(`${name}/${requiredMethod}`);
    if(c.credentialResolver&&typeof c.credentialResolver!=='function'&&!method(c.credentialResolver,'resolve'))mismatches.push('credentialResolver/resolve');
    const consumers=c.consumerRegistry?.list()??[];
    const durableConsumers=c.db?c.db.prepare('SELECT data FROM event_consumers').all().map(r=>JSON.parse(String(r.data)) as {spec:{name:string;version:string};fingerprint:string}):[];
    const consumerRegistered=!!graph.healthConsumer&&isHealthControlConsumer(graph.healthConsumer)&&consumers.includes(graph.healthConsumer)&&graph.healthConsumer.spec.name==='runtime-health-trigger'&&durableConsumers.some(v=>v.spec.name===graph.healthConsumer!.spec.name&&v.spec.version===graph.healthConsumer!.spec.version&&v.fingerprint===c.eventEngine?.runtime.hash(graph.healthConsumer!.spec));
    facts.push(['durableHealthConsumer',consumerRegistered]);
    if(!consumerRegistered)missing.push('runtime-health-consumer');
    if(!consumers.some(v=>v.spec.name==='runtime-security-pause'&&isHealthControlConsumer(v)))missing.push('runtime-security-pause-consumer');
    const hookStates=graph.recoveryHooks.map(hook=>({id:identity(hook),registered:!!c.eventEngine&&method(c.eventEngine,'hasRecoveryHook')&&Reflect.get(c.eventEngine,'hasRecoveryHook').call(c.eventEngine,hook)===true}));facts.push(['recoveryHooks',hookStates]);
    const recoveryRegistered=hookStates.length>0&&hookStates.every(h=>h.registered);if(!recoveryRegistered)missing.push('runtime-recovery-hook');
    if(c.healthMonitor){relation('monitor.security',c.healthMonitor.security,c.security);relation('monitor.engine',c.healthMonitor.engine,c.eventEngine);}
    if(c.monitorWorker){relation('monitorWorker.monitor',c.monitorWorker.monitor,c.healthMonitor);const worker=Reflect.get(c.monitorWorker,'eventWorker');if(worker)relation('monitorWorker.engine',worker.engine,c.eventEngine);else unresolved.push('monitorWorker.eventWorker');}
    const probeIssues:string[]=[],probeTypes=new Set<string>();
    const probeNames=new Set<string>();
    for(const binding of graph.probeBindings){const actualTarget=getProbeTarget(binding.probe),inMonitor=!!c.healthMonitor?.probes.includes(binding.probe);facts.push(['probe',identity(binding.probe),binding.probe.component_id,binding.probe.check_type,identity(binding.target),actualTarget?identity(actualTarget):null,inMonitor]);
      const name=`${binding.probe.check_type}/${binding.probe.component_id}`;if(probeNames.has(name))duplicates.push(`probe/${name}`);probeNames.add(name);
      if(!inMonitor||actualTarget!==binding.target)probeIssues.push(`probe/${binding.probe.component_id}/unbound`);else probeTypes.add(binding.probe.check_type);
      const expected:Partial<Record<HealthProbe['check_type'],unknown>>={PROXY:c.proxy,GATEWAY:c.modelGateway,BUDGET:c.budget,ASSESSMENT:c.security,DRIFT:c.driftMonitor??c.configurationResolver,PROCESS:c.processDiscovery,ADAPTER:c.agentAdapter,SESSION:c.agentAdapter};
      if(expected[binding.probe.check_type]!==binding.target)probeIssues.push(`probe/${binding.probe.component_id}/target`);
    }
    for(const probe of c.healthMonitor?.probes??[])if(!graph.probeBindings.some(b=>b.probe===probe))probeIssues.push(`probe/${probe.component_id}/undeclared`);
    for(const type of ['PROXY','GATEWAY','BUDGET','ASSESSMENT','DRIFT',...(graph.mode==='AGENT_EXECUTION'?['ADAPTER','SESSION','PROCESS']:[])])if(!probeTypes.has(type))probeIssues.push(`probe/${type}/missing`);
    unresolved.push(...probeIssues);
    if(graph.mode==='AGENT_EXECUTION'){
      const liveVerified=graph.scope!=='FAKE_HOST'&&graph.liveExecution?.verification_status==='VERIFIED';
      if(graph.scope!=='FAKE_HOST'&&!liveVerified)mismatches.push('AGENT_EXECUTION_REAL_NOT_VERIFIED');
      if(c.agentAdapter){const protocol=Reflect.get(c.agentAdapter,'contextProtocol');if(liveVerified?protocol!=='agentflow-real-context-v1':(Reflect.get(c.agentAdapter,'structuredContextProtocol')!=='agentflow-fake-context-v1'||protocol!=='agentflow-fake-context-v1'))mismatches.push('adapter/role-context-protocol');}
      if(c.agentRegistry&&c.agentAdapter){try{relation('agent.registry-adapter',c.agentRegistry.adapter(c.agentAdapter.id),c.agentAdapter);}catch{missing.push('registered-agent-adapter');}
        const capabilities=c.agentAdapter.describeCapabilities();for(const name of ['session_creation','task_submission'])if(!capabilities.some(v=>v.name===name&&v.support==='SUPPORTED'))mismatches.push(`adapter/${name}`);facts.push(['agentCapabilities',capabilities]);}
      if(c.agentOrchestrator){relation('agent.registry',c.agentOrchestrator.registry,c.agentRegistry);relation('agent.kernel',c.agentOrchestrator.kernel,c.kernel);relation('agent.evidence',c.agentOrchestrator.evidence,c.evidence);relation('agent.budget',c.agentOrchestrator.budget,c.budget);}
      if(c.agentOrchestrator){relation('agent.attempts',c.agentOrchestrator.attempts,c.attempts);relation('agent.gate',c.agentOrchestrator.gate,c.executionGate);relation('agent.operations.kernel',c.agentOrchestrator.operations.kernel,c.kernel);relation('agent.operations.evidence',c.agentOrchestrator.operations.evidence,c.evidence);relation('agent.operations.budget',c.agentOrchestrator.operations.budget,c.budget);}
      for(const name of ['roleInvocations','handoffDelivery','roleExecutionEvidence'] as const)if(!c[name])missing.push(name);
      if(c.roleInvocations){relation('invocation.kernel',c.roleInvocations.kernel,c.kernel);relation('invocation.gateway',c.roleInvocations.gateway,c.modelGateway);relation('invocation.agents',c.roleInvocations.agents,c.agentOrchestrator);relation('invocation.context',c.roleInvocations.assembler,c.contextAssembler);}
      if(c.handoffWorker){relation('handoffWorker.worker',c.handoffWorker.worker,c.eventWorker);relation('handoffWorker.delivery',c.handoffWorker.delivery,c.handoffDelivery);}
      if(c.crossRoleResults){relation('resultSets.kernel',c.crossRoleResults.kernel,c.kernel);relation('resultSets.evidence',c.crossRoleResults.evidence,c.evidence);relation('resultSets.invocation',c.crossRoleResults.invocations,c.roleInvocations);}
      if(c.handoffDelivery){relation('delivery.invocation',c.handoffDelivery.invocations,c.roleInvocations);relation('delivery.contracts',c.handoffDelivery.handoffs,c.handoffContracts);}
      if(c.roleExecutionEvidence){relation('results.gate',c.roleExecutionEvidence.gate,c.executionGate);relation('results.invocation',c.roleExecutionEvidence.invocations,c.roleInvocations);}
      if(c.agentAdapter&&c.acpClient){const binding=Reflect.get(c.agentAdapter,'transportBinding');if(typeof binding==='function')relation('agent.transport',binding.call(c.agentAdapter),c.acpClient);else unresolved.push('agent.transport');}
      if(c.acpClient&&!method(c.acpClient,'request'))mismatches.push('acpClient/request');
      if(c.contextManagement&&!method(c.contextManagement,'assemble'))mismatches.push('contextManagement/assemble');
    }
    const registered=Object.entries(c).filter(([,v])=>v!==undefined).map(([name,value])=>({component_id:name,instance_id:identity(value!)})).sort((a,b)=>a.component_id.localeCompare(b.component_id));
    const optional=graph.mode==='MODEL_ONLY'?requiredAgent.filter(name=>!c[name]):[];
    const gatewayStatus:CompletenessStatus=missing.some(v=>['modelGateway','modelProvider','securityPermitAuthority','usageRecorder','budget','proxy'].includes(v))||duplicates.some(v=>v.startsWith('provider/'))||mismatches.some(v=>v.startsWith('provider/'))||unresolved.some(v=>v.startsWith('gateway.')||v.startsWith('proxy.')||v.startsWith('provider/'))?'BLOCKED':'VERIFIED';
    const gateStatus:CompletenessStatus=!c.core||!c.db||!c.executionGate||!c.security||!c.kernel?.store.permits||!c.contractAuthority||!c.launcher||unresolved.some(v=>v.startsWith('core.database')||v.startsWith('execution.database')||v.startsWith('contract.')||v.startsWith('launcher.'))?'BLOCKED':'VERIFIED';
    return {execution_verification:graph.mode==='MODEL_ONLY'?'MODEL_ONLY':graph.scope==='FAKE_HOST'?(missing.length||duplicates.length||mismatches.length||unresolved.length?'AGENT_EXECUTION_NOT_VERIFIED':'AGENT_EXECUTION_FAKE_VERIFIED'):graph.liveExecution?.verification_status==='VERIFIED'&&!missing.length&&!duplicates.length&&!mismatches.length&&!unresolved.length?'AGENT_EXECUTION_LIVE_VERIFIED':'AGENT_EXECUTION_REAL_NOT_VERIFIED',id:randomUUID(),host_instance_id:graph.hostInstanceId,project_id:graph.projectId,runtime_profile_id:graph.runtimeProfileId,assembly_manifest_version:1,registered_components:registered,missing_components:[...new Set(missing)],optional_missing_components:optional,duplicate_components:duplicates,unresolved_dependencies:[...new Set(unresolved)],capability_mismatches:mismatches,probe_registration_status:consumerRegistered&&!probeIssues.length?'VERIFIED':'BLOCKED',recovery_registration_status:recoveryRegistered?'VERIFIED':'BLOCKED',gateway_coverage_status:gatewayStatus,security_gate_status:gateStatus,assembly_fingerprint:createHash('sha256').update(JSON.stringify({host:graph.hostInstanceId,project:graph.projectId,profile:graph.runtimeProfileId,mode:graph.mode,scope:graph.scope,registered,missing,duplicates,unresolved,mismatches,facts,revoked:graph.revokedComponents??[]})).digest('hex'),verification_status:missing.length||duplicates.length||mismatches.length?'BLOCKED':unresolved.length?'PARTIAL':'VERIFIED',verified_at:now,scope:graph.scope,allowed_boundaries:graph.mode};
  }
}
