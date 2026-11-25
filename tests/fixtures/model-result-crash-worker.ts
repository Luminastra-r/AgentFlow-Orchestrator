import {readFileSync} from 'node:fs';
import {openDatabase,SqliteExecutionStore,ExecutionKernel,EvidenceService,LocalEvidenceFiles,BudgetService,AgentRegistry,SqliteAgentStore,ModelRegistry,ModelGateway,SqliteModelJournal,HttpModelProvider,RuntimeSecurity,RolePermissionService,ContextSourceService,ContextAssembler,HandoffService,RoleInvocationService,runtime,type RoleInvocationInput,type ModelProfile,type RoleRoute} from '../../src/index.js';
const [mode,path,file,stamp]=process.argv.slice(2);if(!path||!file||!stamp)throw Error('Args required');
const input=JSON.parse(readFileSync(file,'utf8')) as {invocation:RoleInvocationInput;profiles:ModelProfile[];routes:RoleRoute[];origin:string};
const db=openDatabase(path),clock={...runtime,now:()=>stamp},kernel=new ExecutionKernel(new SqliteExecutionStore(db),clock),evidence=new EvidenceService(kernel,new LocalEvidenceFiles(`${path}.evidence`)),budget=new BudgetService(kernel,evidence),registry=new AgentRegistry(new SqliteAgentStore(db),clock),models=new ModelRegistry(input.profiles,input.routes);
const provider=new HttpModelProvider({id:'provider',kind:'compatible',protocol:'chat-completions',base_url:`${input.origin}/v1`,secret_ref:'fake',allow_loopback_http:true,capabilities:{streaming:true,streaming_usage:true,json_object:true,reasoning:true,images:true}},()=> 'fake-test-key');
const gateway=new ModelGateway(kernel,evidence,budget,models,[provider],new SqliteModelJournal(db)),permissions=new RolePermissionService(registry,models,new RuntimeSecurity(db),budget),sources=new ContextSourceService(kernel,evidence),assembler=new ContextAssembler(sources,permissions),handoffs=new HandoffService(sources,assembler,permissions),invocations=new RoleInvocationService(permissions,assembler,handoffs,gateway,null,()=>{});
if(mode==='crash'){
 const dispatch=gateway.operations.dispatch.bind(gateway.operations);gateway.operations.dispatch=async(...args)=>{await dispatch(...args);process.exit(81);};
 await invocations.invoke(input.invocation,'model-crash');throw Error('Crash point not reached');
}else{
 const resumed=await invocations.resumePending();console.log(JSON.stringify({resumed,view:invocations.get(input.invocation.invocation_id,input.invocation.scope.project_id)}));db.close();
}
