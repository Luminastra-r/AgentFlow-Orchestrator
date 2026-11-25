import { readFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase,SqliteExecutionStore,ExecutionKernel,EvidenceService,LocalEvidenceFiles,AttemptService,BudgetService,ExecutionGate,AgentRegistry,SqliteAgentStore,AgentOrchestrator,LocalWorkspaces,DeepSeekHarnessAdapter,StdioJsonRpcPeer,runtime,ModelRegistry,ModelGateway,SqliteModelJournal,RuntimeSecurity,RolePermissionService,ContextSourceService,ContextAssembler,HandoffService,ConsumerRegistry,agentObservationConsumer,EventEngine,SqliteEventStore,type ModelProfile,type RoleRoute } from '../../src/index.js';
import { RoleInvocationService,type RoleInvocationInput } from '../../src/application/roles/invocation.js';
const [mode,path,file,stamp]=process.argv.slice(2);if(!path||!file||!stamp)throw Error('Arguments missing');
const input=JSON.parse(readFileSync(file,'utf8')) as {invocation:RoleInvocationInput;profiles:ModelProfile[];routes:RoleRoute[]};
const db=openDatabase(path,5000),clock={...runtime,now:()=>stamp},kernel=new ExecutionKernel(new SqliteExecutionStore(db),clock),evidence=new EvidenceService(kernel,new LocalEvidenceFiles(`${path}.evidence`)),attempts=new AttemptService(kernel,evidence),budget=new BudgetService(kernel,evidence),gate=new ExecutionGate(kernel,evidence,attempts),store=new SqliteAgentStore(db),registry=new AgentRegistry(store,clock),directory=dirname(path);
const peer=new StdioJsonRpcPeer({executable:process.execPath,args:[fileURLToPath(new URL('./fake-acp-peer.js',import.meta.url)),JSON.stringify({roleContext:true,delayMs:100,stateFile:join(directory,'fake-state.json')})],cwd:directory}),adapter=new DeepSeekHarnessAdapter(peer,clock,1500);
await registry.registerAdapter(adapter);
const workspaces=new LocalWorkspaces();workspaces.register('one',join(directory,'workspace one'),[input.invocation.scope.project_id]);
const agents=new AgentOrchestrator(store,registry,kernel,evidence,attempts,budget,gate,workspaces,{isolate:async()=>({confirmed:false,method:'none',detail:'No OS verification'})});
const models=new ModelRegistry(input.profiles,input.routes),permissions=new RolePermissionService(registry,models,new RuntimeSecurity(db),budget),sources=new ContextSourceService(kernel,evidence),assembler=new ContextAssembler(sources,permissions),handoffs=new HandoffService(sources,assembler,permissions),gateway=new ModelGateway(kernel,evidence,budget,models,[],new SqliteModelJournal(db));
const invocations=new RoleInvocationService(permissions,assembler,handoffs,gateway,agents,backend=>{if(backend!=='AGENT_ADAPTER'||adapter.structuredContextProtocol!=='agentflow-fake-context-v1')throw Error('Fake scope only');});

if(mode!=='recover'){
 const session=store.atomic(tx=>tx.agentList('agent_sessions').find(s=>s.creationKey===`role-invocation/${input.invocation.invocation_id}/session`)!);
 await adapter.resumeSession({externalSessionId:session.externalSessionId!,cwd:join(directory,'workspace one'),profile:registry.profile(session.profileId)});
}
if(mode==='rollback-prepared'){
 const original=agents.prepareDispatchIn.bind(agents);
 agents.prepareDispatchIn=(...args)=>{original(...args);process.exit(71);};
}
if(mode==='prepared')agents.sendPrepared=async()=>{process.exit(72);};
if(mode==='before-dispatch')agents.operations.dispatch=async()=>{process.exit(73);};
if(mode==='sent-before-ack')peer.onNotification((method,params)=>{
 if(method==='session/update'&&typeof params==='object'&&params!==null&&'update' in params&&typeof params.update==='object'&&params.update!==null&&'sessionUpdate' in params.update&&params.update.sessionUpdate==='tool_call')process.exit(74);
});
if(mode==='after-ack'){
 const original=agents.operations.dispatch.bind(agents.operations);
 agents.operations.dispatch=async(...args)=>{await original(...args);process.exit(75);};
}
if(mode==='recover'){
 invocations.recover();const resumed=await invocations.resumePending();
 console.log(JSON.stringify({resumed,operations:kernel.store.atomic(tx=>tx.list('external_operations').map(o=>({id:o.id,status:o.status,dispatchCount:o.dispatchCount})))}));
 agents.dispose();adapter.dispose();db.close();
}else{
 await invocations.invoke(input.invocation,'atomic-crash');
 if(mode==='after-evidence'){
  const consumers=new ConsumerRegistry();consumers.register(agentObservationConsumer);const engine=new EventEngine(new SqliteEventStore(db),consumers,clock);engine.register();
  let n=0;while(engine.tick('crash-evidence')>0)if(++n>100)throw Error('Event storm');agents.pump(false);process.exit(76);
 }
 throw Error('Crash point not reached');
}
