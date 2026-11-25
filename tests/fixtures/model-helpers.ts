import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { HttpModelProvider, ModelGateway, ModelRegistry, SqliteModelJournal, type ModelProfile, type ModelRequest, type Protocol, type RoleRoute } from '../../src/index.js';
import { executionFixture } from './execution-helpers.js';
const caps={streaming:true,streaming_usage:true,json_object:true,reasoning:true,images:true};
const profile=(id='p',provider='provider',protocol:Protocol='chat-completions'):ModelProfile=>({model_profile_id:id,provider_id:provider,display_name:'Display name',model_alias:'alias',provider_model_id:'api-model',api_protocol:protocol,capabilities:caps,pricing_profile_id:'fake-v1',enabled:true,quality_rank:1,timeout_policy:{max_ms:10000},retry_policy:{max_attempts:1}});
const route=(role='builder',id='p'):RoleRoute=>({role_id:role,model_profile_id:id,policy:'FIXED_MODEL',fallback:{allowed:false,profiles:[],requires_confirmation:false,reduced_confidence:false}});
export async function setup(t:TestContext,kind:'openai'|'deepseek'|'compatible'='compatible',mode='ok',limit=100000,multiRole=false){
  const f=executionFixture(t,{model:true,files:30,limit});let calls=0;let lastBody:Record<string,unknown>={};
  const protocol:Protocol=kind==='openai'?'responses':'chat-completions';
  const usage=kind==='openai'?{input_tokens:100,output_tokens:20,total_tokens:120,input_tokens_details:{cached_tokens:30},output_tokens_details:{reasoning_tokens:5}}:{prompt_tokens:100,completion_tokens:20,total_tokens:120,prompt_cache_hit_tokens:30,prompt_tokens_details:{cached_tokens:30},completion_tokens_details:{reasoning_tokens:5}};
  const server=createServer(async(req,res)=>{
    res.setHeader('Connection','close');
    calls++;const parts=[];for await(const c of req)parts.push(Buffer.from(c));lastBody=JSON.parse(Buffer.concat(parts).toString()) as Record<string,unknown>;
    assert.equal(req.headers.authorization,'Bearer fake-test-key');assert.equal(lastBody.model,'api-model');assert.equal(req.url,protocol==='responses'?'/v1/responses':'/v1/chat/completions');
    if(/^http-/.test(mode)){res.writeHead(Number(mode.slice(5))).end('{"error":"secret-must-not-persist"}');return;}
    if(mode==='timeout'){await new Promise(r=>setTimeout(r,80));res.destroy();return;}
    if(mode==='lost'){res.destroy();return;}
    if(mode==='invalid'){res.end('not-json');return;}
    if(mode.startsWith('request-id'))res.setHeader('x-request-id','http-request-1');
    const u=mode==='missing'?undefined:mode==='partial'?{prompt_tokens:100}:usage;
    const body=protocol==='responses'?{id:'resp-1',model:'api-model',status:'completed',output:[{type:'message',content:[{type:'output_text',text:'hello'}]}],usage:u}:{id:'chat-1',model:'api-model',choices:[{message:{role:'assistant',content:'hello'},finish_reason:'stop'}],usage:u};
    if(mode==='reasoning'&&protocol==='chat-completions')Object.assign(body.choices![0]!.message,{reasoning_content:'Fake reasoning context'});
    if(!lastBody.stream){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const write=(b:unknown)=>res.write(`data: ${JSON.stringify(b)}\n\n`);
    const toolMode=mode==='tools'&&!(lastBody.messages as {role:string}[]).some(m=>m.role==='tool');
    if(protocol==='responses')write({type:'response.output_text.delta',delta:'hello'});else if(toolMode)write({id:'chat-1',model:'api-model',choices:[{delta:{role:'assistant',tool_calls:[{index:0,id:'call-1',type:'function',function:{name:'lookup',arguments:'{\"q\":\"fake\"}'}}]},finish_reason:null}]});else write({id:'chat-1',model:'api-model',choices:[{delta:{content:'hello'},finish_reason:null}]});
    if(mode==='request-id-interrupted'){await new Promise(r=>setTimeout(r,20));res.destroy();return;}
    if(mode==='interrupted'){res.destroy();return;}
    if(mode==='slow-stream')await new Promise(r=>setTimeout(r,100));
    if(protocol==='responses')write({type:'response.completed',response:body});else {write({id:'chat-1',model:'api-model',choices:[{delta:{},finish_reason:toolMode?'tool_calls':'stop'}],...(kind==='deepseek'?{usage:u}:{})});if(u&&kind!=='deepseek'){write({choices:[],usage:u});if(mode==='duplicate')write({choices:[],usage:u});if(mode==='conflict')write({choices:[],usage:{...u,completion_tokens:21,total_tokens:121}});}res.write('data: [DONE]\n\n');}
    res.end();
  });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const address=server.address();assert(address&&typeof address!=='string');
  const provider=new HttpModelProvider({id:'provider',kind,protocol,base_url:`http://127.0.0.1:${address.port}/v1`,secret_ref:'env:FAKE',capabilities:caps,allow_loopback_http:true},()=>mode==='no-secret'?undefined:'fake-test-key');
  if(multiRole){const snapshot={requirements:['R1'],tasks:['project-manager','planner','builder'].map(role=>({...f.task.spec,key:role,title:role})),dependencies:[],milestones:[]};const version=f.core.createVersion(f.plan.id,f.version.id,snapshot,'roles-v2');f.core.approveVersion(version.id,1,version.contentHash,'owner','roles-approve');f.core.activateVersion(version.id,f.version.id,'roles-active');f.core.refreshReadiness(version.id,'roles-ready');f.version=version;f.task=f.core.tasks(version.id).find(t=>t.spec.key==='builder')!;}
  const p=profile('p','provider',protocol),registry=new ModelRegistry([p],multiRole?['project-manager','planner','builder'].map(r=>route(r)):[route()]),journal=new SqliteModelJournal(f.db);
  const gateway=new ModelGateway(f.kernel,f.evidence,f.budget,registry,[provider],journal);
  const price=f.budget.createPricing({provider:'provider',modelId:'api-model',currency:'USD',unitsPerCurrency:1000000,inputPrice:2,outputPrice:5,cachedInputPrice:1,tokensPerPriceUnit:1,effectiveAt:f.clock.now(),pricingVersion:'fake-v1'},'model-price');
  const attempt=f.attempts.create(f.task.id,'builder','model-attempt');f.attempts.start(attempt.id,'model','local-session','model-start');
  const roleAttempts=new Map([['builder',attempt]]);if(multiRole)for(const role of ['project-manager','planner']){const task=f.core.tasks(f.version.id).find(t=>t.spec.key===role)!;const a=f.attempts.create(task.id,role,role+'/attempt');f.attempts.start(a.id,'model',role+'/session',role+'/start');roleAttempts.set(role,a);}
  const request=(role='builder'):ModelRequest=>({request_id:randomUUID(),project_id:f.project.id,plan_version_id:f.version.id,task_id:roleAttempts.get(role)!.taskId,attempt_id:roleAttempts.get(role)!.id,role_id:role,messages:[{role:'user',content:'hello'}],response_format:'text',max_output_tokens:100,estimated_input_tokens:200,timeout:1000});
  return {...f,gateway,provider,journal,request,price,calls:()=>calls,lastBody:()=>lastBody};
}
