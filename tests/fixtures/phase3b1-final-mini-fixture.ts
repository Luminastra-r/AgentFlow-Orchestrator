import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { executionFixture,planSnapshot } from './execution-helpers.js';
import { AgentRegistry,AgentOrchestrator,SqliteAgentStore,LocalWorkspaces,DeepSeekHarnessAdapter,StdioJsonRpcPeer,ModelRegistry,ModelGateway,SqliteModelJournal,HttpModelProvider,defaultRoleContractConfig,composeRuntimeHost,type RuntimeHost } from '../../src/index.js';
import { CrossRoleResultSets } from '../../src/application/roles/result-sets.js';
import { recordDeliveryGap } from '../../src/application/delivery/gaps.js';
import type { RoleScope,ContextSourceConfig } from '../../src/domain/role-context.js';
import { migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
export async function finalMiniFixture(t:TestContext,options:{reviewOldTarget?:boolean;noClose?:boolean;delayMs?:number;mode?:string}={}){
 let cleanupHost:RuntimeHost|undefined;t.after(async()=>{await cleanupHost?.shutdown();});
 const f=executionFixture(t,{limit:10000000}),root=join(f.directory,'cross-role-workspace');mkdirSync(root);
 const snapshot=Object.assign(planSnapshot({expectedOperationTypes:['AGENT_DISPATCH','MODEL_INVOCATION','AGENT_CANCEL'],requiredOperationTypes:['AGENT_DISPATCH','MODEL_INVOCATION'],minimumSuccessfulOperations:{AGENT_DISPATCH:2,MODEL_INVOCATION:5},maximumOperationCount:20,requiredEvidenceTypes:['FILE_ARTIFACT','FILE_MANIFEST','TEST_REPORT','REVIEW_REPORT','AGENT_EXECUTION_LOG'],expectedOutputCount:1,completionConditions:{requireTests:true,requireInputOutputMapping:true,requireSettledCosts:true},inputManifest:f.task.spec.executionContract!.inputManifest!}),{milestones:[] as {key:string;title:string;criteria:string[];taskKeys:string[]}[]});snapshot.tasks[0]!.reviewerRequired=true;snapshot.tasks[0]!.requiredChecks=['artifact-test'];
 for(const key of ['files2','files3','files4','files5']) snapshot.tasks.push({...snapshot.tasks[0]!,key,title:`Artifact ${key}`});
 const contract={projectId:f.project.id,version:1,originalGoalReference:'request',goalStatement:'artifact',inScope:['artifact'],outOfScope:[],requiredDeliverables:['output'],milestoneRequirements:['MODEL','FEATURE','DELIVERY'],integrationRequirements:['run'],finalAcceptanceCriteria:['works'],requiredToolCapabilities:[],workflowPolicyReference:'w',workspacePolicyReference:'ws',budgetPolicyReference:'b',securityPolicyReference:'s',humanFinalApprovalRequired:true,supersedesReference:null};
 const keys=['files','files2','files3','files4','files5'];
 const rule={taskKeys:keys,artifacts:keys.map(taskKey=>({taskKey,snapshotPath:taskKey+'.json'})),checks:keys.map(taskKey=>({taskKey,checkId:'artifact-test'}))};
 const coverage={projectId:f.project.id,criteria:[{criterion:'run',...rule},{criterion:'works',...rule}]};
 snapshot.milestones.push({key:'MODEL',title:'Model',criteria:['model verified'],taskKeys:['files','files2']},{key:'FEATURE',title:'Feature',criteria:['CLI verified'],taskKeys:['files3','files4']},{key:'DELIVERY',title:'Delivery',criteria:['delivery verified'],taskKeys:['files5']});
 const policy={projectId:f.project.id,integrationChecks:[{id:'json-artifacts-v1',criterion:'run'},{id:'mini-cli-v1',criterion:'works'}],deliverables:[{name:'output',paths:keys.map(k=>k+'.json')}],milestones:[{key:'MODEL',taskKeys:['files','files2'],criteria:[{criterion:'model verified',coverageCriteria:['run']}]},{key:'FEATURE',taskKeys:['files3','files4'],criteria:[{criterion:'CLI verified',coverageCriteria:['works']}]},{key:'DELIVERY',taskKeys:['files5'],criteria:[{criterion:'delivery verified',coverageCriteria:['works']}]}]};
 snapshot.requirements.push('delivery-contract-sha256:'+f.kernel.runtime.hash(contract),'delivery-coverage-sha256:'+f.kernel.runtime.hash(coverage),'delivery-formal-policy-sha256:'+f.kernel.runtime.hash(policy));
 const version=f.core.createVersion(f.plan.id,f.version.id,snapshot,'closure-version');f.core.approveVersion(version.id,1,version.contentHash,'owner','closure-approval');f.core.activateVersion(version.id,f.version.id,'closure-activate');f.core.refreshReadiness(version.id,'closure-ready');const tasks=f.core.tasks(version.id);let task=tasks.find(t=>t.spec.key==='files')!;
 const peer=new StdioJsonRpcPeer({executable:process.execPath,args:[fileURLToPath(new URL('./phase3b1-final-peer.js',import.meta.url)),JSON.stringify({roleContext:true,noClose:options.noClose??false,delayMs:options.delayMs??20,mode:options.mode??'normal',stateFile:join(f.directory,'sessions.json')})],cwd:f.directory}),adapter=new DeepSeekHarnessAdapter(peer,f.clock,2000),store=new SqliteAgentStore(f.db),registry=new AgentRegistry(store,f.clock);await registry.registerAdapter(adapter);t.after(()=>adapter.dispose());
 const profile=registry.registerProfile({agentId:'builder',agentName:'Fake Builder',adapterType:adapter.id,contractVersion:'1',runtimeProfile:'closure',defaultModel:'fake/model',agentPreset:null,requiredCapabilities:['session_creation','task_submission'],permissionScope:{projectIds:[f.project.id],workspaceAliases:['closure'],allowPathDisclosure:true,readArtifacts:true},concurrencyLimit:3,timeoutPolicy:{requestMs:2000,cancelMs:100},enabled:true},'closure-profile');
 const workspaces=new LocalWorkspaces();workspaces.register('closure',root,[f.project.id]);const agents=new AgentOrchestrator(store,registry,f.kernel,f.evidence,f.attempts,f.budget,f.gate,workspaces,{isolate:async()=>({confirmed:false,method:'NONE',detail:'No real OS claim'})});t.after(()=>agents.dispose());
 let reviews=0,calls=0;const rolesSeen:string[]=[];
 const server=createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw);const system=JSON.parse(body.messages[0].content),role=system.role_instructions.role_id;rolesSeen.push(role);calls++;const data=JSON.parse(body.messages[1].content).data_only;const sets=data.filter((c:any)=>c.source_type==='EVIDENCE'&&c.content?.evidence?.evidenceType==='ROLE_RESULT_SET');const set=options.reviewOldTarget?sets.find((c:any)=>c.content.content.parent_result_set_id===null):sets.find((c:any)=>c.content.content.parent_result_set_id!==null)??sets[0];const text=role==='reviewer'?JSON.stringify({verdict:++reviews===1?'REQUEST_CHANGES':'PASS',findings:reviews===1?['Repair required']:[],result_set_id:set.content.evidence.id,snapshot_digest:set.content.content.snapshot_digest}):JSON.stringify({advice:'Within approved task only'});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:`call-${calls}`,model:'fake/model',choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15,prompt_tokens_details:{cached_tokens:0}}}));});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});const address=server.address();if(!address||typeof address==='string')throw Error('No port');
 const models=new ModelRegistry([{model_profile_id:'fake',provider_id:'provider',display_name:'Fake',model_alias:'fake',provider_model_id:'fake/model',api_protocol:'chat-completions',capabilities:{streaming:false,streaming_usage:false,json_object:true,reasoning:false},pricing_profile_id:'closure-price',enabled:true,quality_rank:0,timeout_policy:{max_ms:3000},retry_policy:{max_attempts:1}}],['pm','planner','builder','reviewer'].map(role_id=>({role_id,model_profile_id:'fake',policy:'FIXED_MODEL',fallback:{allowed:false,profiles:[],requires_confirmation:false,reduced_confidence:false}})));
 const provider=new HttpModelProvider({id:'provider',kind:'compatible',protocol:'chat-completions',base_url:`http://127.0.0.1:${address.port}/v1`,secret_ref:'fake',capabilities:{streaming:false,streaming_usage:false,json_object:true,reasoning:false},allow_loopback_http:true},()=> 'fake');
 const gateway=new ModelGateway(f.kernel,f.evidence,f.budget,models,[provider],new SqliteModelJournal(f.db));f.budget.createPricing({provider:'provider',modelId:'fake/model',currency:'USD',unitsPerCurrency:1000000,inputPrice:1,outputPrice:1,cachedInputPrice:0,tokensPerPriceUnit:1,effectiveAt:f.clock.now(),pricingVersion:'closure-price'},'closure-price');
 migrate(f.db,acceptanceMigrations);
 const host=composeRuntimeHost({fakeAcceptance:{workspaceRoot:root},db:f.db,projectId:f.project.id,runtimeProfileId:'closure-fake',runtime:f.clock,evidenceRoot:join(f.directory,'evidence'),authorizedRoots:[f.directory],modelRegistry:models,providers:[provider],scope:'FAKE_HOST',mode:'AGENT_EXECUTION',adopt:{core:f.core,kernel:f.kernel,evidence:f.evidence,attempts:f.attempts,budget:f.budget,executionGate:f.gate,agentRegistry:registry,agentOrchestrator:agents},agentRuntime:{adapter,acpClient:peer,workspaces,isolation:{isolate:async()=>({confirmed:false,method:'NONE',detail:'No real OS proof'})}}});cleanupHost=host;const {roleService:permissions,contextSources:sources,contextAssembler:assembler,handoffContracts:handoffs,roleInvocations:invocations,handoffDelivery:delivery}=host;const results=new CrossRoleResultSets(f.kernel,f.evidence,invocations);
 const roles=Object.fromEntries((['PROJECT_MANAGER','PLANNER','BUILDER','REVIEWER'] as const).map(type=>{const role_id={PROJECT_MANAGER:'pm',PLANNER:'planner',BUILDER:'builder',REVIEWER:'reviewer'}[type];return [role_id,registry.registerRoleContract(defaultRoleContractConfig(type,{project_id:f.project.id,role_id,permission_scope:{task_ids:tasks.map(t=>t.id),workspace_aliases:['closure'],read_roots:[root],write_roots:type==='BUILDER'?[root]:[]},execution_backend:{kind:type==='BUILDER'?'AGENT_ADAPTER':'MODEL_GATEWAY',agent_profile_id:type==='BUILDER'?profile.id:null},model_routing_policy:{policy:'FIXED_MODEL',allowed_profile_ids:['fake'],requires_escalation_reason:type==='PLANNER'||type==='REVIEWER'},escalation_policy:{allowed_reasons:['HUMAN_REQUEST','COMPLEX_INCIDENT'],max_requests:20},context_policy:{required_types:[],optional_types:['INCIDENT','EVIDENCE','ATTEMPT'],max_tokens:200000,sensitivity_ceiling:'PROJECT'}}),`role-${role_id}`)];})) as Record<string,ReturnType<typeof registry.roleContract>>;
 const roleBudgets=Object.fromEntries(['pm','planner','builder','reviewer'].map(role=>[role,f.budget.createAccount({projectId:f.project.id,scope:'ROLE',scopeId:role,parentId:f.account.id,currency:'USD',unitsPerCurrency:1000000,hardLimit:10000000,reservationLimit:10000000,warningThresholdBps:8000,unknownCostPolicy:'BLOCK_NEW'},`budget-${role}`)]));
 let a=f.attempts.create(task.id,'builder','closure-attempt'),builderHandoff=f.clock.id();const builderId=delivery.invocationId(builderHandoff),session=await agents.createSession(f.project.id,profile.id,'closure',`role-invocation/${builderId}/session`);f.attempts.start(a.id,profile.adapterType,session.externalSessionId!,'closure-start');
 let scope:RoleScope={project_id:f.project.id,plan_version_id:version.id,task_id:task.id,attempt_id:a.id,execution_generation:a.executionGeneration,workspace_alias:'closure'};
 const base={context_type:'PROJECT' as const,project_id:f.project.id,plan_version_id:null,task_id:null,attempt_id:null,execution_generation:null,source_version:'1',sensitivity_level:'PROJECT' as const,expires_at:null};for(const source_type of ['USER_REQUIREMENT','SECURITY_POLICY'] as const)sources.publishApproved({...base,source_type,source_reference:{table:'AUTHORED',id:source_type},authored_content:{text:source_type}},source_type);
 const ref=(source_type:ContextSourceConfig['source_type'],table:ContextSourceConfig['source_reference']['table'],id:string)=>sources.register({...base,context_type:source_type==='EVIDENCE'?'EVIDENCE':'EXECUTION',plan_version_id:version.id,task_id:task.id,attempt_id:a.id,execution_generation:a.executionGeneration,source_type,source_reference:{table,id},authored_content:null},f.clock.id());
 const assemble=(role:string,evidenceIds:string[]=[])=>{ref('PLAN_VERSION','plan_versions',version.id);ref('TASK','tasks',task.id);ref('ATTEMPT','task_attempts',a.id);for(const id of evidenceIds){f.evidence.verify(id);ref('EVIDENCE','evidence_records',id);}for(const incident of f.gate.incidents(a.id))ref('INCIDENT','incident_contexts',incident.id);return assembler.assemble({role_contract_id:roles[role]!.id,scope,token_budget:200000,required_context_ids:[],optional_context_ids:sources.list(scope).map(s=>s.id),required_evidence_ids:evidenceIds},f.clock.id());};
 const engine=host.components.eventEngine!;
 const edge=async(source:string,target:string,evidenceIds:string[]=[],sourceInvocation?:string,handoffId=f.clock.id())=>{const id=delivery.invocationId(handoffId);if(target==='builder'&&handoffId!==builderHandoff)await agents.createSession(f.project.id,profile.id,'closure',`role-invocation/${id}/session`);const pkg=assemble(target,evidenceIds);const h=handoffs.register({handoff_id:handoffId,project_id:f.project.id,source_role:source,target_role:target,source_role_contract_id:roles[source]!.id,target_role_contract_id:roles[target]!.id,task_id:task.id,attempt_id:a.id,plan_version_id:version.id,execution_generation:a.executionGeneration,context_package_id:pkg.id,escalation_reason:source==='pm'&&target==='planner'?'COMPLEX_INCIDENT':null,required_artifacts:evidenceIds,expected_outputs:[...task.spec.expectedOutputs],acceptance_conditions:[...task.spec.requiredChecks],deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),budget_scope:{account_id:f.account.id,max_cost:target==='builder'?0:500000},permission_scope:[target==='builder'?'SUBMIT_TASK_RESULT':target==='reviewer'?'REVIEW_MILESTONE':'READ_PROJECT_CONTEXT'],handoff_status:'VALIDATED',idempotency_key:handoffId},f.clock.id());const options={dispatch_protocol:'ATOMIC_V1' as const,estimated_cost:target==='builder'?0:500000,source_authorization_reference:version.id,reason:'HUMAN_REQUEST' as const,max_output_tokens:100,timeout_ms:2000,...(sourceInvocation?{source_invocation_id:sourceInvocation}:{})};delivery.request(h.id,f.project.id,options,f.clock.id());while(engine.tick('closure')>0){}await delivery.pump();if(!f.kernel.store.atomic(tx=>tx.repositories.receipts.get(`role-invocation/${id}`)))await delivery.dispatch(h.id,f.project.id,options,'diagnostic');return {id,h,pkg,view:invocations.get(id,f.project.id)};};
 const collect=()=>{while(engine.tick('closure')>0){}agents.pump(false);};
 const beginNext=async(key:string)=>{task=tasks.find(t=>t.spec.key===key)!;a=f.attempts.create(task.id,'builder',`closure-attempt-${key}`);builderHandoff=f.clock.id();const id=delivery.invocationId(builderHandoff);const next=await agents.createSession(f.project.id,profile.id,'closure',`role-invocation/${id}/session`);f.attempts.start(a.id,profile.adapterType,next.externalSessionId!,`closure-start-${key}`);scope={project_id:f.project.id,plan_version_id:version.id,task_id:task.id,attempt_id:a.id,execution_generation:a.executionGeneration,workspace_alias:'closure'};};
 return {...f,root,get task(){return task},version,contract,coverage,policy,get a(){return a},get scope(){return scope},session,roles,profile,agents,registry,permissions,sources,assembler,handoffs,invocations,delivery,results,gateway,engine,host,assemble,ref,edge,collect,get builderHandoff(){return builderHandoff},beginNext,roleBudgets,calls:()=>calls,rolesSeen};
}
export interface MiniBindings {artifacts:{taskKey:string;snapshotPath:string;evidenceId:string}[];checks:{taskKey:string;checkId:string;evidenceId:string}[]}
/** Runs the five approved tasks through Fake ACP, Collector, Node check, Reviewer
 * repair and the original Task Gate. Repairs are required for files2 and files3;
 * the initial artifacts fail their checks before the repaired version is accepted. */
export async function completeFiveMiniTasks(f:Awaited<ReturnType<typeof finalMiniFixture>>,options:{onRound?:(round:'SYNTAX'|'FEATURE')=>void}={}):Promise<MiniBindings>{
 const bindings:MiniBindings={artifacts:[],checks:[]};
 for(let i=0;i<5;i++){
  if(i)await f.beginNext('files'+(i+1));
  const taskKey=f.task.spec.key, path=taskKey+'.json', suffix=String(i);
  async function publish(invocationId:string,parent:string|null){
   f.collect();const view=f.invocations.get(invocationId,f.project.id);
   const records=f.kernel.store.atomic(tx=>tx.list('evidence_records').filter(e=>e.attemptId===f.a.id));
   const artifacts=records.filter(e=>e.evidenceType==='FILE_ARTIFACT'&&e.operationId===view.operation!.id);
   assert.equal(artifacts.length,1);
   const manifest=records.filter(e=>e.evidenceType==='FILE_MANIFEST').at(-1)!;
   const digest=f.kernel.runtime.hash(artifacts.map(e=>({id:e.id,hash:e.contentHash})).sort((a,b)=>a.id.localeCompare(b.id)));
   const check=spawnSync(process.execPath,['-e',"const a=require(process.argv[1]);if(!a.inputId||!a.inputHash||!a.output)process.exit(1)",join(f.root,path)],{encoding:'utf8',windowsHide:true});
   assert.equal(check.status,0);
   const report=f.evidence.recorder('SYSTEM_VERIFICATION','fake-test-runner').record({attemptId:f.a.id,operationId:view.operation!.id,evidenceType:'TEST_REPORT',content:{checkId:'artifact-test',passed:true,snapshotDigest:digest,exitCode:check.status}},f.clock.id());f.evidence.verify(report.id);
   return f.results.create({invocation_id:invocationId,project_id:f.project.id,artifact_evidence_ids:artifacts.map(e=>e.id),manifest_evidence_id:manifest.id,test_evidence_ids:[report.id],parent_result_set_id:parent},f.clock.id());
  }
  assert.notEqual(f.gate.submit(f.a.id,'missing evidence','initial-'+suffix).status,'ACCEPTED');
  const pkg=f.assemble('pm'),pmId=f.clock.id();
  await f.invocations.invoke({invocation_id:pmId,dispatch_protocol:'ATOMIC_V1',scope:f.scope,role_contract_id:f.roles.pm!.id,context_package_id:pkg.id,budget_account_id:f.account.id,estimated_cost:500000,source_authorization_reference:f.version.id,deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),max_output_tokens:100,timeout_ms:2000},'pm-'+suffix);
  const planner=await f.edge('pm','planner',[],pmId),builder=await f.edge('planner','builder',[],planner.id,f.builderHandoff),first=await publish(builder.id,null);
  if(i===1 || i===2){
   const broken=join(f.directory,'initial-check-'+suffix);mkdirSync(broken);
   for(const artifact of [...bindings.artifacts.map(b=>b.snapshotPath),path]){
    const part=JSON.parse(readFileSync(join(f.root,artifact),'utf8')) as {name:string;source:string};
    writeFileSync(join(broken,part.name),part.source);
   }
   const run=(...args:string[])=>spawnSync(process.execPath,args,{cwd:broken,encoding:'utf8',windowsHide:true});
   if(i===1) assert.notEqual(run('--check','storage.cjs').status,0);
   else {const data=join(broken,'data.json');assert.equal(run('cli.cjs',data,'add','test').status,0);assert.notEqual(run('cli.cjs',data,'complete','0').status,0);}
   assert.equal(recordDeliveryGap(f.kernel,f.version.id,'PROJECT',f.project.id,'initial-gap-'+suffix).status,'INCOMPLETE');
   options.onRound?.(i===1?'SYNTAX':'FEATURE');
  }
  const review1=await f.edge('builder','reviewer',[first.id],builder.id);
  const report1=f.results.review({invocation_id:review1.id,project_id:f.project.id,result_set_id:first.id,provider_response_evidence_id:(review1.view.receipt as {model_response_evidence_id:string}).model_response_evidence_id},'review1-'+suffix);
  assert.notEqual(f.gate.submit(f.a.id,'review requested repair','review-gate-'+suffix).status,'ACCEPTED');
  const pm=await f.edge('reviewer','pm',[report1.id],review1.id),repair=await f.edge('pm','builder',[],pm.id),second=await publish(repair.id,first.id);
  const review2=await f.edge('builder','reviewer',[second.id],repair.id);
  const report2=f.results.review({invocation_id:review2.id,project_id:f.project.id,result_set_id:second.id,provider_response_evidence_id:(review2.view.receipt as {model_response_evidence_id:string}).model_response_evidence_id},'review2-'+suffix);
  await f.edge('reviewer','pm',[report2.id],review2.id);
  assert.equal(f.gate.submit(f.a.id,'verified fake result','final-'+suffix).status,'ACCEPTED');
  const task=f.core.getTask(f.task.id),a=f.kernel.store.atomic(tx=>tx.repositories.acceptances.get(task.acceptanceId!));
  bindings.artifacts.push({taskKey,snapshotPath:path,evidenceId:a.artifactEvidenceIds[0]!});bindings.checks.push({taskKey,checkId:'artifact-test',evidenceId:a.checks[0]!.evidenceId});
 }
 return bindings;
}







