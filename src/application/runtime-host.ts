import { z } from 'zod';
import { AuthorizedRuntimeFiles } from '../infrastructure/runtime-discovery/authorized-files.js';
import type { CompleteRuntimeInput } from './runtime-discovery/configuration-completeness.js';
import type { CapabilityDeclaration } from './runtime-discovery/plugin-permissions.js';
import { digest } from '../infrastructure/security/inventory.js';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { ModelProvider } from '../ports/model-provider.js';
import type { EvidenceFiles } from '../ports/execution-store.js';
import type { Runtime } from '../ports/unit-of-work.js';
import type { Inventory,Assessment } from '../domain/security/models.js';
import type { RuntimeCompletenessProof,RuntimeRequirementReport } from '../domain/security/runtime-completeness.js';
import { runtimeRequirementNames } from '../domain/security/runtime-completeness.js';
import { runtime as defaultRuntime } from '../infrastructure/runtime.js';
import { SqliteUnitOfWork } from '../infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../infrastructure/persistence/sqlite/execution-store.js';
import { SqliteEventStore } from '../infrastructure/persistence/sqlite/event-store.js';
import { SqliteModelJournal } from '../infrastructure/persistence/sqlite/model-journal.js';
import { notificationsFor } from '../infrastructure/persistence/sqlite/wake.js';
import { LocalEvidenceFiles } from '../infrastructure/evidence/local-files.js';
import { ModelMeteringProxy,type GatewayCredential } from '../infrastructure/adapters/model-metering-proxy.js';
import { ManagedProcessDiscovery,WindowsProcessDiscoveryAdapter,LinuxProcessDiscoveryAdapter } from '../infrastructure/runtime-discovery/processes.js';
import { Core } from './core.js';
import { ExecutionKernel } from './execution/kernel.js';
import { EvidenceService } from './execution/evidence.js';
import { BudgetService } from './execution/budget.js';
import { AttemptService } from './execution/attempts.js';
import { ExecutionGate } from './execution/gate.js';
import { ModelGateway } from './model-gateway.js';
import { ModelRegistry } from './model-registry.js';
import { ConsumerRegistry,taskDependencyReadiness } from './events/consumer.js';
import { EventEngine } from './events/engine.js';
import { EventWorker } from './events/worker.js';
import { RuntimeSecurity } from './security/runtime-security.js';
import { UnattendedRuntimeAuthority } from './security/unattended.js';
import { UnattendedLauncher } from './security/unattended-launcher.js';
import { runtimeSecurityConsumer } from './security/consumer.js';
import { registerLiveHost } from './security/live-host.js';
import { RuntimeHealthMonitor,proxyHealthProbe,type HealthProbe } from './runtime-discovery/health-monitor.js';
import { gatewayHealthProbe,budgetHealthProbe,assessmentHealthProbe } from './runtime-discovery/health-probes.js';
import { RuntimeMonitorWorker } from './runtime-discovery/monitor-worker.js';
import { bindProbeTarget } from './runtime-discovery/probe-bindings.js';
import { RuntimeConfigurationCompleteness } from './runtime-discovery/configuration-completeness.js';
import { SafePackageResolver } from './runtime-discovery/package-resolver.js';
import { PluginPermissionValidator,CapabilityDeclarationSchema,type PluginValidationInput } from './runtime-discovery/plugin-permissions.js';
import { HostAssemblyVerifier,type RuntimeHostGraph,type RuntimeHostComponents } from './runtime-discovery/host-assembly.js';
import { ensure } from '../domain/errors.js';
import { AgentRegistry } from './agents/registry.js';
import { SqliteAgentStore } from '../infrastructure/persistence/sqlite/agent-store.js';
import { RolePermissionService } from './roles/role-service.js';
import { ContextSourceService } from './context/sources.js';
import { ContextAssembler } from './context/assembler.js';
import { HandoffService } from './context/handoff.js';
import { AgentOrchestrator } from './agents/orchestrator.js';
import { AgentWorkspaceWriterFence } from './agents/writer-fence.js';
import { DshLiveDispatchGuard } from './agents/live-guard.js';
import { LiveDshAuthorizationSchema, decideDshPermission, validateLiveAuthorization, type LiveDshAuthorization } from '../domain/agents/live-execution.js';
import { CredentialAdmissionSchema, DshBillingAuthorizationSchema, DshModelAdmissionSchema, LocalProviderProofSchema, FreeProviderProofSchema } from '../domain/agents/provider-admission.js';
import { TaskContinuationDriver,TaskContinuationWorker,ContinuationConfigSchema } from './autonomy/continuation.js';
import { ProviderEgressGateway,EgressGatewayConfigSchema } from './providers/egress-gateway.js';
import { ReplanProposalService } from './autonomy/replanning.js';
import { HostLeaseService } from './autonomy/host-lease.js';
import { CostReportService } from './autonomy/cost-report.js';
import { integrationReadinessConsumer } from './delivery/git-integration.js';
import { agentObservationConsumer } from './agents/consumer.js';
import { RoleInvocationService } from './roles/invocation.js';
import { HandoffWorker } from './context/worker.js';
import { CrossRoleResultSets, type ReviewerClassifier } from './roles/result-sets.js';
import { classifyReviewerProvider, type ReviewerProviderLike } from './roles/reviewer-source.js';
import { HandoffDeliveryService } from './context/delivery.js';
import { RoleExecutionEvidenceService } from './roles/execution-evidence.js';
import type { AgentAdapter, JsonRpcPeer, WorkspaceAccess, IsolationAuthority } from '../ports/agent-adapter.js';
import { FakeAcceptanceProofHost } from './delivery/fake-host-proof.js';
import { FakeFormalAcceptance, type FakeFormalInput, type FormalTrustScope } from './delivery/formal-fake.js';
import { goalMap } from './delivery/goal-map.js';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isAbsolute, relative, sep } from 'node:path';

export interface ComposeRuntimeHostOptions {db:DatabaseSync;projectId:string;runtimeProfileId:string;evidenceRoot:string;evidenceFiles?:EvidenceFiles;authorizedRoots:readonly string[];modelRegistry:ModelRegistry;providers:readonly ModelProvider[];credentials?:readonly GatewayCredential[];credentialResolver?:{resolve:(reference:string)=>string|undefined};runtime?:Runtime;scope?:'FAKE_HOST'|'CONTROLLED_HOST';mode?:'MODEL_ONLY'|'AGENT_EXECUTION';adopt?:Partial<RuntimeHostComponents>;agentRuntime?:{adapter:AgentAdapter;acpClient:JsonRpcPeer;workspaces:WorkspaceAccess;isolation:IsolationAuthority};fakeAcceptance?:{workspaceRoot:string;scope?:FormalTrustScope};autoContinuation?:z.input<typeof ContinuationConfigSchema>;
/** Explicit real-DSH canary authority; omitting it keeps real agent execution unverified. */
liveExecution?:{authorization:z.input<typeof LiveDshAuthorizationSchema>;localProviderProof?:z.input<typeof LocalProviderProofSchema>;freeProviderProof?:z.input<typeof FreeProviderProofSchema>};
/** Explicit paid-provider authority plus the already-admitted credential and model. */
billingExecution?:{authorization:z.input<typeof DshBillingAuthorizationSchema>;credential:z.input<typeof CredentialAdmissionSchema>;model:z.input<typeof DshModelAdmissionSchema>};
/** Host-owned Provider Egress Gateway. When present, every Builder provider HTTP
 * request traverses AgentFlow's request-level budget and audit boundary. */
egress?:Omit<z.input<typeof EgressGatewayConfigSchema>,'projectId'>;
/** Durable single-owner execution lease over the existing SQLite database. */
hostInstanceId?:string;hostLease?:{ttlMs?:number;heartbeatMs?:number;owner?:string};}
/** One actual application root for the hosted execution path and Fake Host harness. Construction never starts a Worker or model call. */
export function composeRuntimeHost(options:ComposeRuntimeHostOptions){
  const a=options.adopt??{},db=options.db,r=options.runtime??a.kernel?.runtime??defaultRuntime;
  const core=a.core??new Core(new SqliteUnitOfWork(db),r),kernel=a.kernel??new ExecutionKernel(new SqliteExecutionStore(db),r),security=a.security??new RuntimeSecurity(db);
  const evidence=a.evidence??new EvidenceService(kernel,options.evidenceFiles??new LocalEvidenceFiles(options.evidenceRoot)),attempts=a.attempts??new AttemptService(kernel,evidence),budget=a.budget??new BudgetService(kernel,evidence),executionGate=a.executionGate??new ExecutionGate(kernel,evidence,attempts);
  const modelGateway=a.modelGateway??new ModelGateway(kernel,evidence,budget,options.modelRegistry,options.providers,new SqliteModelJournal(db));
  const agentRegistry=a.agentRegistry??new AgentRegistry(new SqliteAgentStore(db),r);
  const liveAuthorization: LiveDshAuthorization | undefined = options.liveExecution ? validateLiveAuthorization(options.liveExecution.authorization, r.now()) : undefined;
  if(liveAuthorization){
    ensure(options.mode==='AGENT_EXECUTION'&&options.agentRuntime,'LIVE_EXECUTION_HOST','Live authorization requires an Agent Execution host runtime');
    ensure(liveAuthorization.project_id===options.projectId,'LIVE_AUTHORIZATION_SCOPE','Live authorization project differs from the host project');
  }
  const billingAuthorization = options.billingExecution ? DshBillingAuthorizationSchema.parse(options.billingExecution.authorization) : undefined;
  const liveGuard=liveAuthorization?new DshLiveDispatchGuard(liveAuthorization,r,options.billingExecution?{authorization:billingAuthorization!,credential:CredentialAdmissionSchema.parse(options.billingExecution.credential),model:DshModelAdmissionSchema.parse(options.billingExecution.model)}:undefined,options.liveExecution?.localProviderProof,options.liveExecution?.freeProviderProof):undefined;
  if(options.billingExecution&&!liveAuthorization)ensure(false,'BILLING_LIVE_AUTHORIZATION','Billing authorization requires a live execution authorization');
  const roleService=new RolePermissionService(agentRegistry,modelGateway.registry,security,budget),contextSources=new ContextSourceService(kernel,evidence);
  const contextAssembler=new ContextAssembler(contextSources,roleService),handoffContracts=new HandoffService(contextSources,contextAssembler,roleService);
  const agentOrchestrator=a.agentOrchestrator??(options.agentRuntime?new AgentOrchestrator(new SqliteAgentStore(db),agentRegistry,kernel,evidence,attempts,budget,executionGate,options.agentRuntime.workspaces,options.agentRuntime.isolation,liveGuard):null);
  const roleInvocations=new RoleInvocationService(roleService,contextAssembler,handoffContracts,modelGateway,agentOrchestrator,backend=>{
    const proof=assembly();ensure(proof.verification_status==='VERIFIED','INVOCATION_HOST_ASSEMBLY','Current actual Host assembly is required');
    if(backend==='AGENT_ADAPTER'){
      if(graph.scope==='FAKE_HOST')ensure(proof.execution_verification==='AGENT_EXECUTION_FAKE_VERIFIED','AGENT_EXECUTION_REAL_NOT_VERIFIED','Only negotiated test-peer execution is verified for the Fake Host');
      else{
        ensure(proof.execution_verification==='AGENT_EXECUTION_LIVE_VERIFIED'&&graph.liveExecution?.verification_status==='VERIFIED','AGENT_EXECUTION_REAL_NOT_VERIFIED','Real Agent execution requires an explicitly verified live authorization');
        const adapter=options.agentRuntime?.adapter as {contextProtocol?:string}|undefined;
        ensure(adapter?.contextProtocol==='agentflow-real-context-v1','LIVE_CONTEXT_PROTOCOL','Real DSH context protocol is not negotiated');
      }
    }
  },liveAuthorization,billingAuthorization);
  if(liveAuthorization&&options.agentRuntime){
    const adapter=options.agentRuntime.adapter,observe=Reflect.get(adapter,'setPermissionPolicy');
    ensure(typeof observe==='function','LIVE_PERMISSION_POLICY_UNSUPPORTED','Live execution requires an adapter with a trusted permission policy hook');
    observe.call(adapter,(input:{sessionId:string;toolCallId:string;observed:{title?:string;rawInput?:unknown}|null})=>{
      const session=agentOrchestrator!.store.atomic(tx=>tx.agentList('agent_sessions').find(s=>s.externalSessionId===input.sessionId));
      ensure(session&&session.projectId===options.projectId,'LIVE_PERMISSION_SESSION','Permission request session is not an authorized host session');
      const root=options.agentRuntime!.workspaces.authorize(session.projectId,session.workspaceAlias);
      return decideDshPermission({authorization:liveAuthorization,workspaceRoot:root,toolCallId:input.toolCallId,observed:input.observed});
    });
  }
  // One Host-owned egress gateway: created here, started only by an explicit
  // host.startEgress() call, and closed by shutdown(). It owns no second budget
  // or ledger: every request reuses OperationService, BudgetService and the
  // existing Evidence/Operation tables.
  let egressGateway:ProviderEgressGateway|undefined;
  if(options.egress){
    ensure(options.mode==='AGENT_EXECUTION','EGRESS_HOST_MODE','Provider egress requires an Agent Execution host');
    const sessionBinding=(dispatchOperationId:string)=>{
      if(!agentOrchestrator)return null;
      const dispatch=agentOrchestrator.store.atomic(tx=>tx.agentList('agent_dispatches').find(item=>item.binding.operationId===dispatchOperationId));
      const session=dispatch?agentOrchestrator.store.atomic(tx=>tx.agentGet('agent_sessions',dispatch.sessionId)):null;
      return {agentSessionId:session?.id??null,externalSessionId:session?.externalSessionId??null};
    };
    egressGateway=new ProviderEgressGateway({kernel,evidence,budget,sessionBinding},EgressGatewayConfigSchema.parse({...options.egress,projectId:options.projectId}));
  }
  const handoffDelivery=new HandoffDeliveryService(handoffContracts,roleInvocations,...(agentOrchestrator?[agentOrchestrator] as const:[]));
  const roleExecutionEvidence=new RoleExecutionEvidenceService(kernel,evidence,executionGate,roleInvocations);
  const consumers=new ConsumerRegistry();consumers.register(handoffDelivery.consumer((source,ctx)=>ctx.core.enqueueHandoffDelivery(source,ctx.key('ready'))));if(agentOrchestrator)consumers.register(agentObservationConsumer);consumers.register(taskDependencyReadiness);consumers.register(runtimeSecurityConsumer(p=>!security.check(p,'HOST_PAUSE').allowed));
  const engine=new EventEngine(new SqliteEventStore(db),consumers,options.runtime??defaultRuntime),worker=new EventWorker(engine,randomUUID(),notificationsFor(db));
  const handoffWorker=new HandoffWorker(worker,handoffDelivery,notificationsFor(db));
  // Reviewer provenance is derived from the actual provider origin, never from
  // model text or a role name. Loopback fixtures are explicitly test-only.
  const classifyReviewer: ReviewerClassifier = input => classifyReviewerProvider(modelGateway.providers as readonly ReviewerProviderLike[], input.provider);
  const crossRoleResults=new CrossRoleResultSets(kernel,evidence,roleInvocations,classifyReviewer);
  const authority=new UnattendedRuntimeAuthority(security),launcher=new UnattendedLauncher(authority,core,worker),proxy=a.proxy??new ModelMeteringProxy(modelGateway,options.credentials??[]);
  const configurationResolver=new RuntimeConfigurationCompleteness(options.authorizedRoots),packageResolver=new SafePackageResolver(options.authorizedRoots),pluginValidator=new PluginPermissionValidator();
  const processAdapter=process.platform==='win32'?new WindowsProcessDiscoveryAdapter():new LinuxProcessDiscoveryAdapter();
  const processDiscovery=a.processDiscovery??new ManagedProcessDiscovery(processAdapter);
  const driftMonitor={resolve:()=>security.history('configuration',options.projectId).at(-1)};
  const bound=(probe:HealthProbe,target:object)=>({probe:bindProbeTarget(probe,target),target});
  const probeBindings=[bound({component_id:'proxy',check_type:'PROXY',probe:async signal=>{const address=proxy.server.address(),policy=security.binding(options.projectId)?.policy;if(!address||typeof address==='string'||!policy)return 'UNAVAILABLE';const expected=new URL(policy.proxy_url);if(expected.hostname!=='127.0.0.1'||Number(expected.port||80)!==address.port)return 'UNKNOWN';return proxyHealthProbe(policy.proxy_url).probe(signal);}},proxy),bound(gatewayHealthProbe(modelGateway),modelGateway),bound(budgetHealthProbe(budget),budget),bound(assessmentHealthProbe(security,options.projectId),security),bound({component_id:'host-configuration',check_type:'DRIFT',probe:async()=>{const s=security.history<Inventory>('inventory',options.projectId).at(-1);return s&&security.filesUnchanged(s)?'HEALTHY':'UNKNOWN';}},driftMonitor)];
  if(options.agentRuntime){
    const adapter=options.agentRuntime.adapter;
    probeBindings.push(bound({component_id:'role-adapter',check_type:'ADAPTER',probe:async signal=>adapter.probeHealth?adapter.probeHealth(signal):'UNKNOWN'},adapter));
    probeBindings.push(bound({component_id:'role-sessions',check_type:'SESSION',probe:async signal=>{const sessions=agentOrchestrator!.store.atomic(tx=>tx.agentList('agent_sessions'));if(!sessions.length)return 'HEALTHY';if(sessions.some(s=>s.status!=='CLOSED'&&(!s.externalSessionId||s.status!=='OPEN')))return 'UNKNOWN';if(!adapter.probeSession)return 'UNKNOWN';const observations=await Promise.all(sessions.filter(s=>s.status!=='CLOSED'&&s.externalSessionId).map(s=>adapter.probeSession!(s.externalSessionId!,signal)));return observations.every(o=>o.source==='REMOTE_QUERY'&&o.status==='OPEN')?'HEALTHY':'UNKNOWN';}},adapter));
    probeBindings.push(bound({component_id:'role-processes',check_type:'PROCESS',probe:async()=>{const discover=Reflect.get(processDiscovery,'discover');if(typeof discover==='function')discover.call(processDiscovery);return 'UNKNOWN';}},processDiscovery));
  }
  const monitor=new RuntimeHealthMonitor(security,engine,probeBindings.map(p=>p.probe),10000,1000,4,options.mode??'MODEL_ONLY');monitor.bindProject(options.projectId);const healthConsumer=monitor.consumer();consumers.register(healthConsumer);
  const monitorWorker=new RuntimeMonitorWorker(monitor,randomUUID(),notificationsFor(db));
  const recoveryHooks=[()=>modelGateway.operations.recover(),()=>monitor.recover(),()=>roleInvocations.recover()];for(const hook of recoveryHooks)engine.addRecoveryHook(hook);engine.register();
  const components:Partial<RuntimeHostComponents>={...a,core,db,kernel,evidence,attempts,budget,executionGate,eventEngine:engine,eventWorker:worker,consumerRegistry:consumers,security,contractAuthority:authority,launcher,modelRegistry:modelGateway.registry,modelGateway,proxy,configurationResolver,packageResolver,pluginValidator,processDiscovery,healthMonitor:monitor,monitorWorker,credentialResolver:options.credentialResolver??{resolve:modelGateway.providers[0]?.credentialResolverBinding?.()??(()=>undefined)},driftMonitor,agentRegistry,roleService,contextSources,contextAssembler,handoffContracts,roleInvocations,handoffDelivery,roleExecutionEvidence,handoffWorker,crossRoleResults,...(agentOrchestrator?{agentOrchestrator,contextManagement:contextAssembler}:{}),...(options.agentRuntime?{agentAdapter:options.agentRuntime.adapter,acpClient:options.agentRuntime.acpClient}:{})};
  const hostInstanceId=options.hostInstanceId??randomUUID();
  const graph:RuntimeHostGraph={hostInstanceId,projectId:options.projectId,runtimeProfileId:options.runtimeProfileId,mode:options.mode??'MODEL_ONLY',scope:options.scope??'CONTROLLED_HOST',...(liveGuard?{liveExecution:liveGuard.status}:{}),components,healthConsumer,recoveryHooks,probeBindings};
  const hostLease=options.autoContinuation?new HostLeaseService(db,{
    projectId:options.projectId,hostInstanceId,
    ...(options.hostLease?.ttlMs!==undefined?{ttlMs:options.hostLease.ttlMs}:{}),
    ...(options.hostLease?.heartbeatMs!==undefined?{heartbeatMs:options.hostLease.heartbeatMs}:{}),
    ...(options.hostLease?.owner!==undefined?{owner:options.hostLease.owner}:{}),
  }):null;
  const verifier=new HostAssemblyVerifier();
  let nativeSourceFreshness:(()=>boolean)|undefined;
  const live=registerLiveHost(db,options.projectId,{hostInstanceId:graph.hostInstanceId,engine,verify:proof=>{const current=verifier.verify(graph);return (!nativeSourceFreshness||nativeSourceFreshness())&&current.verification_status==='VERIFIED'&&current.assembly_fingerprint===proof.assembly_fingerprint&&proof.policy_hash===digest(JSON.stringify(security.binding(options.projectId)?.policy))&&proof.model_routing_version===r.hash({profiles:modelGateway.registry.profiles,routes:modelGateway.registry.routes});}});
  const assembly=()=>verifier.verify(graph);
  if(agentOrchestrator&&liveAuthorization&&!agentOrchestrator.writerFence)
    agentOrchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));  let fakeAcceptance: undefined | { issue: FakeAcceptanceProofHost['issue']; integration: FakeFormalAcceptance['integration']; milestone: FakeFormalAcceptance['milestone']; project: FakeFormalAcceptance['project']; history: FakeFormalAcceptance['history']; currentEffectiveness: FakeFormalAcceptance['currentEffectiveness']; map: (input:FakeFormalInput,key:string)=>{projectDelivery:string;trustScope:FormalTrustScope}; release: FakeAcceptanceProofHost['release']; settle: FakeAcceptanceProofHost['settle']; setReleaseGuard: FakeAcceptanceProofHost['setReleaseGuard'] };
  if(options.fakeAcceptance){
    const acceptanceScope=options.fakeAcceptance.scope??'TEST_ONLY_FAKE_HOST';
    if(acceptanceScope==='TEST_ONLY_FAKE_HOST')
      ensure(graph.scope==='FAKE_HOST' && graph.mode==='AGENT_EXECUTION','FAKE_ACCEPTANCE_SCOPE','Acceptance test harness requires Fake Agent Host');
    else
      ensure(graph.scope==='CONTROLLED_HOST'&&graph.mode==='AGENT_EXECUTION'&&liveAuthorization&&graph.liveExecution?.verification_status==='VERIFIED','LOCAL_ACCEPTANCE_SCOPE','Local formal acceptance requires a verified live Agent Host');
    const root=realpathSync(options.fakeAcceptance.workspaceRoot);
    ensure(options.authorizedRoots.some(p=>{const base=realpathSync(p),r=relative(base,root);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));}),'FAKE_ACCEPTANCE_ROOT','Workspace must be inside an authorized root');
    const guard=()=>{
      if(acceptanceScope==='TEST_ONLY_FAKE_HOST'){ensure(assembly().verification_status==='VERIFIED','FAKE_ACCEPTANCE_HOST','Current Host assembly required');security.assert(options.projectId,'FAKE_ACCEPTANCE');}
      else{ensure(assembly().execution_verification==='AGENT_EXECUTION_LIVE_VERIFIED'&&graph.liveExecution?.verification_status==='VERIFIED','LOCAL_ACCEPTANCE_HOST','Current live Host assembly required');security.assert(options.projectId,'LOCAL_ACCEPTANCE');}
    };
    // One fence for managed writers and the verifier. Binding is rejected when the
    // Agent store cannot prove it shares this SQLite database.
    if(agentOrchestrator&&!agentOrchestrator.writerFence)agentOrchestrator.bindWorkspaceFence(new AgentWorkspaceWriterFence(db));
    const writerBound=()=>!!agentOrchestrator?.writerFence&&agentOrchestrator.writerFence.database===db;
    const proofs=new FakeAcceptanceProofHost(db,kernel,evidence,options.projectId,root,guard,acceptanceScope),service=new FakeFormalAcceptance(kernel,evidence,proofs);
    // Independent release blockers for the formal verifier hold. Release is only
    // allowed when no managed writer/Session can still touch the workspace and
    // the integration tree has no uncommitted change.
    proofs.setReleaseGuard(identity=>{
      try {
        const overlaps=(a:string,b:string)=>{const probe=relative(a,b);return probe===''||(probe!=='..'&&!probe.startsWith('..'+sep)&&!isAbsolute(probe));};
        const active=(db.prepare("SELECT identity,owner FROM workspace_fences WHERE state <> 'RELEASED'").all() as {identity:string;owner:string}[])
          .filter(row=>overlaps(String(row.identity),identity)&&!String(row.owner).startsWith('fake-acceptance/'));
        if(active.length)return {safe:false,reason:`workspace is held by ${active[0]!.owner}`};
        if(agentOrchestrator){
          const open=agentOrchestrator.store.atomic(tx=>tx.agentList('agent_sessions')).filter(session=>session.projectId===options.projectId&&session.status!=='CLOSED');
          if(open.length)return {safe:false,reason:`${open.length} Agent Session(s) are not CLOSED`};
        }
        let dirty='';
        try{
          dirty=execFileSync('git',['-C',identity,'status','--porcelain=v1','--untracked-files=all'],{encoding:'utf8',timeout:10000,windowsHide:true,stdio:['ignore','pipe','ignore']})
            .split(/\r?\n/).filter(Boolean).filter(line=>!line.includes('.fake-acceptance-')).join('\n');
        }catch{ dirty=''; }
        if(dirty.trim())return {safe:false,reason:'integration workspace has uncommitted changes'};
        return {safe:true,reason:'No live writer, every Session is CLOSED and the workspace is clean'};
      }
      catch(error){return {safe:false,reason:`release guard unavailable: ${error instanceof Error?error.message.slice(0,200):'unknown'}`};}
    });
    const map=(input:FakeFormalInput,key:string)=>{const record=service.history(key);ensure(record.level==='PROJECT'&&record.projectId===options.projectId&&record.planVersionId===input.planVersionId,'FAKE_ACCEPTANCE_SCOPE','Wrong project acceptance');const planId=kernel.store.atomic(tx=>tx.repositories.versions.get(input.planVersionId).planId),view=goalMap(kernel.store,evidence,planId),current=service.currentEffectiveness(input,key);return {...view,projectDelivery:current==='CURRENT'?record.status:current,trustScope:acceptanceScope};};
    // Fail closed while any managed writer could bypass the shared hold.
    const issue: FakeAcceptanceProofHost['issue']=(input)=>{guard();ensure(writerBound(),'FAKE_ACCEPTANCE_WRITER_FENCE_UNBOUND','Managed Agent writers are not fenced by this host');return proofs.issue(input);};
    fakeAcceptance={issue,integration:service.integration.bind(service),milestone:service.milestone.bind(service),project:service.project.bind(service),history:service.history.bind(service),currentEffectiveness:service.currentEffectiveness.bind(service),map,release:proofs.release.bind(proofs),settle:proofs.settle.bind(proofs),setReleaseGuard:proofs.setReleaseGuard.bind(proofs)};
  }
  // Opt-in event-driven continuation. Construction only validates configuration;
  // the single explicit start call remains the only authorized project-run trigger.
  const autoContinuation=options.autoContinuation?(()=>{
    agentOrchestrator?.enableSessionReuse();
    ensure(agentOrchestrator,'AUTONOMY_AGENT_HOST','Auto continuation requires a managed Agent host');
    const driver=new TaskContinuationDriver({core,kernel,evidence,attempts,budget,gate:executionGate,agents:agentOrchestrator,registry:agentRegistry,permissions:roleService,sources:contextSources,assembler:contextAssembler,handoffs:handoffContracts,invocations:roleInvocations,delivery:handoffDelivery,results:crossRoleResults,engine,security,...(fakeAcceptance?{formal:fakeAcceptance}:{}),...(hostLease?{hostLease}:{}),processCheck:async(pid,startedAt)=>{try{const observed=await processAdapter.inspect(pid);if(observed.status==='EXITED')return 'EXITED';if(observed.status==='UNKNOWN')return 'UNKNOWN';return startedAt&&observed.start_time!==startedAt?'EXITED':'ALIVE';}catch{return 'UNKNOWN';}}},ContinuationConfigSchema.parse(options.autoContinuation));
    // PM coordination is one more durable consumer on the existing EventEngine.
    // It has no timer, no model call and no second orchestration loop.
    const coordination=driver.coordination;
    consumers.register(coordination.consumer());
    const replanning=new ReplanProposalService({core,kernel,evidence,attempts,security,worktrees:driver.worktrees,integration:driver.integration,config:{projectId:options.projectId!,planId:driver.config.planId},settle:()=>driver.pump().then(()=>driver.pump()),validateRoleCoverage:(version,tasks)=>{
      const aliases=tasks.map(task=>driver.worktrees?.aliasFor(task)??driver.config.workspaceAlias);
      for(const role of ['pm','planner','builder','reviewer'] as const){
        const configured=agentRegistry.roleContract(driver.config.roles[role].contractId),latest=agentRegistry.roleContractVersions(configured.role_id,configured.project_id).at(-1)??configured;
        ensure(tasks.every(task=>latest.permission_scope.task_ids.includes(task.id)),'REPLAN_ROLE_SCOPE',`${role} contract does not authorize every Task of plan version ${version.version}`);
        ensure(aliases.every(alias=>latest.permission_scope.workspace_aliases.includes(alias)),'REPLAN_ROLE_SCOPE',`${role} contract does not authorize every workspace alias of plan version ${version.version}`);
      }
    }});
    if(driver.integration){consumers.register(integrationReadinessConsumer(driver.integration));}
    engine.register();
    const costReport=new CostReportService({core,kernel,evidence,budget,humanActions:driver.humanActions,cost:driver.cost});
    const continuationWorker=new TaskContinuationWorker(driver,notificationsFor(db),driver.config.scanMs);
    return {driver,integration:driver.integration,worktrees:driver.worktrees,coordination,replanning,cost:driver.cost,humanActions:driver.humanActions,coordinationView:()=>coordination.view(),costReport:(input:Parameters<CostReportService['report']>[0])=>costReport.report(input),start:()=>{const lease=hostLease!.acquire();ensure(lease.acquired,'HOST_LEASE_HELD',lease.acquired?'':lease.reason);hostLease!.startHeartbeat(()=>{continuationWorker.stop();try{egressGateway?.cancelLive('HOST_LEASE_LOST');}catch{/* durable state remains */}});continuationWorker.start();},stop:()=>continuationWorker.stop(),pump:()=>driver.pump(),status:()=>({...driver.status(),hostLease:hostLease?.status()??null}),settle:async(limit=64)=>{let total=0;for(let i=0;i<limit;i++){const n=await driver.pump();total+=n;if(n===0)break;}return total;}};
  })():undefined;
  function publish(inventory:Inventory,reports:RuntimeRequirementReport[],resolutionFingerprint:string){
    ensure(security.history<Inventory>('inventory',options.projectId).at(-1)?.id===inventory.id&&security.filesUnchanged(inventory),'HOST_SNAPSHOT','Current fresh snapshot required');
    ensure(inventory.project_id===options.projectId&&inventory.runtime_profile_id===options.runtimeProfileId,'HOST_SCOPE','Inventory must belong to this host');const binding=security.binding(options.projectId);ensure(binding,'HOST_POLICY','Runtime policy required');const p=assembly();
    const all=runtimeRequirementNames.map(name=>name==='HOST_ASSEMBLY_VERIFICATION'?{name,status:p.verification_status,required:true,evidence_reference:p.id,fingerprint:p.assembly_fingerprint,findings:[],reasons:p.missing_components.concat(p.unresolved_dependencies)}:reports.find(x=>x.name===name)??{name,status:'UNKNOWN' as const,required:true,evidence_reference:inventory.id,fingerprint:resolutionFingerprint,findings:[],reasons:['Required report missing']});
    security.audit('host-assembly',options.projectId,{proof:p},'HOST_ASSEMBLY_VERIFIED');
    const proof:RuntimeCompletenessProof={id:randomUUID(),project_id:options.projectId,runtime_profile_id:options.runtimeProfileId,host_instance_id:graph.hostInstanceId,inventory_snapshot_id:inventory.id,resolution_fingerprint:resolutionFingerprint,policy_hash:digest(JSON.stringify(binding.policy)),model_routing_version:r.hash({profiles:modelGateway.registry.profiles,routes:modelGateway.registry.routes}),credential_mapping_version:binding.policy.credential_mapping_hash,assembly_fingerprint:p.assembly_fingerprint,reports:all,assessed_at:security.now(),expires_at:new Date(Date.parse(security.now())+Math.min(binding.policy.ttl_ms,300000)).toISOString(),scope:graph.scope,allowed_boundaries:graph.mode};
    return security.audit('runtime-completeness',options.projectId,proof as unknown as Record<string,unknown>,'RUNTIME_COMPLETENESS_EVALUATED') as unknown as RuntimeCompletenessProof;
  }
  function providerConsistency():boolean {
    const policy=security.binding(options.projectId)?.policy;
    if(!policy||policy.credential_revoked||policy.credential_expires_at<=security.now()||!modelGateway.providers.length)return false;
    const profiles=modelGateway.registry.profiles.filter(p=>p.enabled),routes=modelGateway.registry.routes;
    if(!profiles.length||!routes.length||routes.some(route=>!profiles.some(p=>p.model_profile_id===route.model_profile_id)))return false;
    if(profiles.some(profile=>!modelGateway.providers.some(p=>p.id===profile.provider_id)))return false;
    return modelGateway.providers.every(provider=>{
      const origin=provider.securityContext?.().origin;if(!origin)return false;
      const url=new URL(origin),port=Number(url.port||(url.protocol==='https:'?443:80));
      const providerProfiles=profiles.filter(p=>p.provider_id===provider.id),providerRoutes=routes.filter(route=>providerProfiles.some(p=>p.model_profile_id===route.model_profile_id));
      if(!providerProfiles.length||!providerRoutes.length)return false;
      return providerRoutes.every(route=>{
        const applicable=policy.destinations.filter(d=>d.hostname===url.hostname&&d.port===port&&d.protocol===url.protocol&&d.allowed_components.includes('gateway')&&d.allowed_projects.includes(options.projectId)&&d.allowed_roles.includes(route.role_id));
        return !applicable.some(d=>d.action!=='ALLOW')&&applicable.some(d=>d.action==='ALLOW'&&d.verification_status==='VERIFIED'&&d.provider_id===provider.id);
      });
    });
  }
  function verifyControlledInventory(inventory:Inventory){
    // AgentFlow's own JSON-only model host can have no plugins. This is not a Cordis completeness claim.
    const source=new AuthorizedRuntimeFiles(options.authorizedRoots);let recognized=true;const schema=z.strictObject({providers:z.record(z.string().min(1),z.strictObject({baseURL:z.string().url(),apiKeyEnv:z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),model_profile_id:z.string().min(1)}))});const policy=security.binding(options.projectId)?.policy;try{if(!inventory.files.length)recognized=false;for(const file of inventory.files){if(!file.path.endsWith('.json')){recognized=false;continue;}const parsed=schema.parse(JSON.parse(source.read(file.path)));if(!Object.keys(parsed.providers).length)recognized=false;for(const [alias,p] of Object.entries(parsed.providers)){if(p.baseURL!==policy?.proxy_url||!modelGateway.registry.profiles.some(m=>m.enabled&&m.model_profile_id===p.model_profile_id)||!policy?.components.some(c=>c.component_name===alias&&c.calls_model&&c.through_proxy&&!c.direct_provider&&c.declared_model_access.includes(p.model_profile_id)))recognized=false;}}}catch{recognized=false;}const onlyModels=inventory.components.every(c=>c.component_type==='MODEL_PROVIDER')&&inventory.discoveries.every(d=>/^providers\.[A-Za-z0-9_.-]+\.(baseURL|apiKeyEnv|model_profile_id)$/.test(d.field_path));const allowedProviders=providerConsistency();const valid=recognized&&onlyModels&&allowedProviders&&!inventory.issues.length&&security.filesUnchanged(inventory);
    const reports:RuntimeRequirementReport[]=runtimeRequirementNames.filter(n=>n!=='HOST_ASSEMBLY_VERIFICATION').map(name=>({name,status:valid?'VERIFIED':'UNKNOWN',required:true,evidence_reference:inventory.id,fingerprint:inventory.fingerprint,findings:[],reasons:valid?['HOST_CONTROLLED_MODEL_CONFIGURATION; no executable plugins']:['Native or unknown assets require complete resolution']}));
    nativeSourceFreshness=undefined;
    return publish(inventory,reports,inventory.fingerprint);
  }
  function prepareNative(input:CompleteRuntimeInput,resources:readonly {component_name:string;schema_path:string;declaration_path:string}[]){
    const resolution=configurationResolver.resolve(input),binding=security.binding(options.projectId);ensure(binding,'HOST_POLICY','Runtime policy required');const files=new AuthorizedRuntimeFiles(options.authorizedRoots),id=randomUUID();
    const discoveries:Inventory['discoveries']=[],destinations:Inventory['destinations']=[];const visit=(v:unknown,path:string)=>{if(v&&typeof v==='object'){for(const [k,x] of Object.entries(v))visit(x,`${path}.${k}`);return;}discoveries.push({source:'effective-native',file_path:input.profile_dir,field_path:path,raw_hash:resolution.fingerprint,effective_value:v,discovered_at:security.now()});if(typeof v==='string'&&/^https?:\/\//.test(v))destinations.push({destination_id:randomUUID(),url:new URL(v).origin,source:path,provider_id:path.match(/providers\.([^.]+)/)?.[1]??null});};visit(resolution.effective_config,'config');
    if(!destinations.some(d=>d.url===new URL(binding.policy.proxy_url).origin))destinations.push({destination_id:randomUUID(),url:new URL(binding.policy.proxy_url).origin,source:'actual-host-proxy',provider_id:'local'});
    let inventory:Inventory={id,project_id:options.projectId,runtime_profile_id:options.runtimeProfileId,discovered_at:security.now(),fingerprint:resolution.fingerprint,files:[...resolution.files],roots:resolution.files.filter(f=>/\.(json|jsonc|ya?ml|toml|env)$/.test(f.path)).map(f=>f.path),discoveries,components:resolution.plugins.map(p=>({component_id:p.component_id,component_name:p.component_name,component_type:p.component_type,source:p.entrypoint??'UNKNOWN',inventory_snapshot_id:id})),destinations,issues:[],completeness:'SCOPED_ONLY'};
    const findConfig=(name:string,rows:typeof resolution.effective_config):unknown=>{for(const row of rows){if(row.disabled===true)continue;if(row.group&&Array.isArray(row.config)){const result=findConfig(name,row.config);if(result!==undefined)return result;continue;}if(row.name===name)return row.config??{};}return undefined;};
    const ambiguousPlugins=new Set(resolution.plugins.filter((p,i,all)=>all.findIndex(other=>other.component_name===p.component_name)!==i).map(p=>p.component_name));
    if(ambiguousPlugins.size)inventory.issues.push('DUPLICATE_ACTIVE_PLUGIN_CONFIGURATION');
    const knownConfigSemantics=resolution.plugins.every(plugin=>{const config=findConfig(plugin.component_name,resolution.effective_config);return !!config&&typeof config==='object'&&!Array.isArray(config)&&Object.keys(config).every(key=>key==='capabilities');});
    if(!knownConfigSemantics)inventory.issues.push('PLUGIN_EFFECTIVE_CONFIGURATION_SEMANTICS_UNKNOWN');
    const validatePlugins=()=>resolution.plugins.map(plugin=>{const resource=resources.find(r=>r.component_name===plugin.component_name);let schema:unknown,declaration:unknown;try{if(resource){schema=JSON.parse(files.read(resource.schema_path));declaration=JSON.parse(files.read(resource.declaration_path));}}catch{/* validator produces UNKNOWN */}const config=findConfig(plugin.component_name,resolution.effective_config),caps=config&&typeof config==='object'&&!Array.isArray(config)?(config as Record<string,unknown>).capabilities:undefined;
      const rawDeclared=declaration&&typeof declaration==='object'&&!Array.isArray(declaration)?(declaration as {capabilities?:unknown}).capabilities:declaration;
      const mapping=proxy.credentialMapping(),modelCaps=[...(Array.isArray(caps)?caps:[]),...(Array.isArray(rawDeclared)?rawDeclared:[])].flatMap(cap=>{const parsed=CapabilityDeclarationSchema.safeParse(cap);return parsed.success&&(parsed.data.type==='MODEL_ACCESS'||parsed.data.type==='EXTERNAL_PROVIDER_ACCESS')?[parsed.data]:[];});
      const activeCredentials=mapping.bindings.filter(c=>c.binding.project_id===options.projectId&&!c.revoked&&c.expires_at>security.now());
      const covered=modelCaps.every(cap=>activeCredentials.some(c=>c.binding.role_id===cap.scope.role_id&&c.model_profile_id===cap.scope.profile_id&&modelGateway.registry.profiles.some(p=>p.model_profile_id===c.model_profile_id&&p.provider_id===cap.scope.provider_id&&c.allowed_model_ids.includes(p.provider_model_id))));
      const credential=mapping.fingerprint===binding.policy.credential_mapping_hash&&covered?{mapping_hash:mapping.fingerprint,allowed_profiles:activeCredentials.map(c=>c.model_profile_id),revoked:false,expires_at:activeCredentials.map(c=>c.expires_at).sort()[0]??security.now()}:undefined;
      const params:PluginValidationInput={plugin,effective_config:config??{},...(resource&&schema!==undefined?{schema:{schema,source:resource.schema_path,evidence_reference:plugin.manifest_hash??'UNKNOWN'}}:{}),declarations:resource&&declaration!==undefined?[{source:resource.declaration_path,evidence_reference:plugin.manifest_hash??'UNKNOWN',capabilities:rawDeclared}]:[],...(Array.isArray(caps)?{effective_capabilities:caps as CapabilityDeclaration[]}:{}),...(binding.policy.components.find(c=>c.component_name===plugin.component_name)?{registration:binding.policy.components.find(c=>c.component_name===plugin.component_name)!}:{}),policy:binding.policy,inventory,resolution_fingerprint:resolution.fingerprint,profiles:modelGateway.registry.profiles,routes:modelGateway.registry.routes,...(credential?{credential}:{}),gateway_allowed_profiles:activeCredentials.map(c=>c.model_profile_id),resolved_dependencies:resolution.package_resolutions.filter(p=>p.status==='VERIFIED').map(p=>p.package_name!).filter(Boolean),now:security.now()};return pluginValidator.validate(params);});
    let validations=validatePlugins();
    for(const [path,hash] of files.observed)if(!inventory.files.some(f=>f.path===path)){inventory.files.push({path,hash});inventory.roots.push(path);}inventory.fingerprint=digest(JSON.stringify({resolution:resolution.fingerprint,resources:[...files.observed]}));const persisted=security.inventory(inventory);if(persisted.id!==inventory.id){inventory=persisted;validations=validatePlugins();}
    security.audit('configuration',options.projectId,{resolution},'RUNTIME_CONFIGURATION_RESOLVED');security.audit('plugin-validation',options.projectId,{inventory_snapshot_id:inventory.id,resolution_fingerprint:resolution.fingerprint,results:validations},'PLUGIN_PERMISSIONS_VALIDATED');
    const report=(name:RuntimeRequirementReport['name'],status:RuntimeRequirementReport['status'],findings:RuntimeRequirementReport['findings']=[]):RuntimeRequirementReport=>({name,status,required:true,evidence_reference:inventory.id,fingerprint:resolution.fingerprint,findings,reasons:status==='VERIFIED'?[]:resolution.unknown_semantics});
    const pluginStatus=ambiguousPlugins.size?'BLOCKED':!knownConfigSemantics?'UNKNOWN':validations.every(v=>v.verification_status==='VERIFIED')?'VERIFIED':validations.some(v=>v.verification_status==='CONFLICT')?'BLOCKED':'UNKNOWN';
    const frozenInput=structuredClone(input),expectedResolution=resolution.fingerprint;
    nativeSourceFreshness=()=>{try{return configurationResolver.resolve(frozenInput).fingerprint===expectedResolution;}catch{return false;}};
    const proof=publish(inventory,[report('CONFIGURATION_COMPLETENESS',resolution.configuration_status),report('PACKAGE_RESOLUTION_COMPLETENESS',resolution.package_status),report('PLUGIN_SCHEMA_VALIDATION',!ambiguousPlugins.size&&validations.every(v=>v.schema_status==='VERIFIED')?'VERIFIED':'UNKNOWN'),report('PLUGIN_PERMISSION_VALIDATION',pluginStatus,validations.flatMap(v=>v.findings)),report('PROVIDER_DECLARATION_CONSISTENCY',providerConsistency()?pluginStatus:'BLOCKED')],resolution.fingerprint);return {resolution,inventory,validations,proof};
  }
  return {graph,assembly,components,security,core,kernel,evidence,attempts,budget,modelGateway,proxy,configurationResolver,packageResolver,pluginValidator,monitor,monitorWorker,worker,authority,launcher,prepareNative,verifyControlledInventory,agentRegistry,roleService,contextSources,contextAssembler,handoffContracts,roleInvocations,handoffDelivery,roleExecutionEvidence,agentOrchestrator,handoffWorker,crossRoleResults,fakeAcceptance,autoContinuation,
    hostLease:hostLease?{status:()=>hostLease.status(),assertHeld:()=>hostLease.assertHeld()}:undefined,
    /** Host-owned provider egress. `start` also recovers interrupted requests as
     * UNKNOWN; credentials are ephemeral and never persisted. */
    egress:egressGateway?{
      gateway:egressGateway,
      start:async()=>{egressGateway!.recover();return egressGateway!.start();},
      status:()=>egressGateway!.status,
      issueCredential:(scope:Parameters<ProviderEgressGateway['issueCredential']>[0])=>egressGateway!.issueCredential(scope),
      revokeCredential:(token:string)=>egressGateway!.revokeCredential(token),
      revokeAttempt:(attemptId:string)=>egressGateway!.revokeAttempt(attemptId),
      cancelLive:(reason?:Parameters<ProviderEgressGateway['cancelLive']>[0])=>egressGateway!.cancelLive(reason),
      close:()=>egressGateway!.close(),
    }:undefined,
    revoke(name:string){graph.revokedComponents=[...(graph.revokedComponents??[]),name];security.invalidate(options.projectId,'CONFIGURATION_DRIFT');},
    async shutdown(){autoContinuation?.stop();hostLease?.stop();handoffWorker.stop();monitorWorker.stop();agentOrchestrator?.dispose();live();try{await egressGateway?.close();if(proxy.server.listening)await proxy.close();}finally{hostLease?.release();}},
    latestAssessment:()=>security.history<Assessment>('assessment',options.projectId).at(-1)};
}
export type RuntimeHost=ReturnType<typeof composeRuntimeHost>;
