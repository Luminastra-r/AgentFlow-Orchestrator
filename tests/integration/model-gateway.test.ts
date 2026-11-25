import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpModelProvider, ModelGateway, ModelRegistry, SqliteModelJournal, ModelMeteringProxy, hashGatewayCredential, priceUsage, parseModelConfig, Core, SqliteUnitOfWork, runtime, openDatabase, migrate, migrations, type ModelProfile, type ModelRequest, type Protocol, type RoleRoute } from '../../src/index.js';
import { executionFixture } from '../fixtures/execution-helpers.js';
import { listenOnSafePort } from '../../src/infrastructure/adapters/safe-listen.js';

function modelChild(path:string,config:string,mode='invoke'):Promise<{code:number|null;out:string}>{return new Promise((resolve,reject)=>{const child=spawn(process.execPath,[fileURLToPath(new URL('../fixtures/model-process-worker.js',import.meta.url)),path,config,mode],{windowsHide:true,stdio:['ignore','pipe','pipe']});let out='';child.stdout.on('data',c=>out+=String(c));child.on('error',reject);child.on('exit',code=>resolve({code,out}));});}

const caps={streaming:true,streaming_usage:true,json_object:true,reasoning:true};
const profile=(id='p',provider='provider',protocol:Protocol='chat-completions'):ModelProfile=>({model_profile_id:id,provider_id:provider,display_name:'Display name',model_alias:'alias',provider_model_id:'api-model',api_protocol:protocol,capabilities:caps,pricing_profile_id:'fake-v1',enabled:true,quality_rank:1,timeout_policy:{max_ms:10000},retry_policy:{max_attempts:1}});
const route=(role='builder',id='p'):RoleRoute=>({role_id:role,model_profile_id:id,policy:'FIXED_MODEL',fallback:{allowed:false,profiles:[],requires_confirmation:false,reduced_confidence:false}});
async function setup(t:TestContext,kind:'openai'|'deepseek'|'compatible'='compatible',mode='ok',limit=100000){
  const f=executionFixture(t,{model:true,files:10,limit});let calls=0;let lastBody:Record<string,unknown>={};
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
    const u=mode==='missing'?undefined:mode==='partial'?{prompt_tokens:100}:usage;
    const body=protocol==='responses'?{id:'resp-1',model:'api-model',status:'completed',output:[{type:'message',content:[{type:'output_text',text:'hello'}]}],usage:u}:{id:'chat-1',model:'api-model',choices:[{message:{role:'assistant',content:'hello'},finish_reason:'stop'}],usage:u};
    if(!lastBody.stream){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const write=(b:unknown)=>res.write(`data: ${JSON.stringify(b)}\n\n`);
    if(protocol==='responses')write({type:'response.output_text.delta',delta:'hello'});else write({id:'chat-1',model:'api-model',choices:[{delta:{content:'hello'},finish_reason:null}]});
    if(mode==='interrupted'){res.destroy();return;}
    if(mode==='slow-stream')await new Promise(r=>setTimeout(r,100));
    if(protocol==='responses')write({type:'response.completed',response:body});else {write({id:'chat-1',model:'api-model',choices:[{delta:{},finish_reason:'stop'}],...(kind==='deepseek'?{usage:u}:{})});if(u&&kind!=='deepseek'){write({choices:[],usage:u});if(mode==='duplicate')write({choices:[],usage:u});}res.write('data: [DONE]\n\n');}
    res.end();
  });await listenOnSafePort(server);t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const address=server.address();assert(address&&typeof address!=='string');
  const provider=new HttpModelProvider({id:'provider',kind,protocol,base_url:`http://127.0.0.1:${address.port}/v1`,secret_ref:'env:FAKE',capabilities:caps,allow_loopback_http:true},()=>mode==='no-secret'?undefined:'fake-test-key');
  const p=profile('p','provider',protocol),registry=new ModelRegistry([p],[route()]),journal=new SqliteModelJournal(f.db);
  const gateway=new ModelGateway(f.kernel,f.evidence,f.budget,registry,[provider],journal);
  const price=f.budget.createPricing({provider:'provider',modelId:'api-model',currency:'USD',unitsPerCurrency:1000000,inputPrice:2,outputPrice:5,cachedInputPrice:1,tokensPerPriceUnit:1,effectiveAt:f.clock.now(),pricingVersion:'fake-v1'},'model-price');
  const attempt=f.attempts.create(f.task.id,'builder','model-attempt');f.attempts.start(attempt.id,'model','local-session','model-start');
  const request=():ModelRequest=>({request_id:randomUUID(),project_id:f.project.id,plan_version_id:f.version.id,task_id:f.task.id,attempt_id:attempt.id,role_id:'builder',messages:[{role:'user',content:'hello'}],response_format:'text',max_output_tokens:100,estimated_input_tokens:200,timeout:10000});
  return {...f,gateway,provider,journal,request,price,calls:()=>calls,lastBody:()=>lastBody};
}

for(const kind of ['openai','deepseek','compatible'] as const){
  test(`${kind}: real HTTP adapter through gateway settles reported cached/reasoning usage`,async t=>{const f=await setup(t,kind);const r=await f.gateway.invoke(f.request());assert.equal(r.response_content,'hello');assert.equal(r.usage.reasoning_tokens,5);assert.equal(r.usage.cached_input_tokens,30);assert.equal(f.budget.balance(f.account.id).spent,270);assert.equal(f.budget.balance(f.account.id).held,0);assert.equal(f.gateway.operations.list()[0]?.status,'SUCCEEDED');assert(r.raw_response_evidence);assert.equal(f.calls(),1);});
  test(`${kind}: streaming final usage settles once and text is delivered`,async t=>{const f=await setup(t,kind);const events=[];for await(const e of f.gateway.stream(f.request()))events.push(e);assert.equal(events.filter(e=>e.type==='text').length,1);assert.equal(events.filter(e=>e.type==='usage').length,1);assert.equal(events.at(-1)?.type,'complete');assert.equal(f.budget.balance(f.account.id).spent,270);});
  for(const mode of ['missing','partial','lost','invalid','timeout','http-400','http-401','http-404','http-429','http-503'])test(`${kind}: ${mode} retains unknown liability without resend`,async t=>{const f=await setup(t,kind,mode);const r=f.request();if(mode==='timeout')r.timeout=20;try{await f.gateway.invoke(r);}catch{}// Wait for the durable terminal state instead of observing a
  // potentially in-flight commit; the deadline is bounded and never retries the call.
  for(let i=0;i<2000;i++){const op=f.gateway.operations.list()[0];if(op&&['UNKNOWN','FAILED','SUCCEEDED'].includes(op.status))break;await new Promise(resolve=>setTimeout(resolve,5));}
  const b=f.budget.balance(f.account.id);assert.equal(b.spent,0);assert.equal(b.held,900);assert.equal(b.unknown,1);assert.equal(f.gateway.operations.list()[0]?.status,'UNKNOWN');await assert.rejects(f.gateway.invoke(r),/Existing call/);if(mode.startsWith('http-')){const codes:Record<string,string>={'http-400':'INVALID_REQUEST','http-401':'AUTHENTICATION','http-404':'MODEL_OR_ENDPOINT_NOT_FOUND','http-429':'RATE_LIMIT','http-503':'UNAVAILABLE'};assert.equal(f.journal.list()[0]?.error_code,codes[mode]);}assert.equal(f.calls(),1);assert(!JSON.stringify(f.journal.list()).includes('secret-must-not-persist'));});
}
test('unsent missing credential is cancelled with trusted proof and reservation released',async t=>{const f=await setup(t,'compatible','no-secret');await assert.rejects(f.gateway.invoke(f.request()),/SECRET_UNAVAILABLE/);assert.equal(f.calls(),0);assert.equal(f.budget.balance(f.account.id).held,0);assert.equal(f.gateway.operations.list()[0]?.status,'CANCELLED');});
test('budget rejects before HTTP and atomically rolls back model operation',async t=>{const f=await setup(t,'compatible','ok',899);await assert.rejects(f.gateway.invoke(f.request()),/Budget reservation/);assert.equal(f.calls(),0);assert.equal(f.gateway.operations.list().length,0);assert.equal(f.journal.list().length,0);});
test('request scope must match trusted Attempt',async t=>{const f=await setup(t);await assert.rejects(f.gateway.invoke({...f.request(),role_id:'reviewer'}));assert.equal(f.calls(),0);});
test('new price cannot change historical call cost; duplicate settlement does not resend',async t=>{const f=await setup(t);const r=f.request();await f.gateway.invoke(r);const {id,rowVersion,createdAt,updatedAt,...price}=f.price; void id;void rowVersion;void createdAt;void updatedAt; f.budget.createPricing({...price,inputPrice:100,pricingVersion:'new'},'new-price');assert.equal(f.budget.balance(f.account.id).spent,270);assert.equal(f.journal.list()[0]?.pricing_snapshot_id,f.price.id);await assert.rejects(f.gateway.invoke(r));assert.equal(f.calls(),1);});
test('precision calculation uses BigInt and currencies stay explicit',async t=>{const f=await setup(t);assert.equal(priceUsage({...f.price,inputPrice:1000000001,outputPrice:0,tokensPerPriceUnit:1000000},{inputTokens:1000001,outputTokens:0,cachedTokens:0}),1000001002);assert.equal(f.price.currency,'USD');});
test('duplicate final usage event does not duplicate charge',async t=>{const f=await setup(t,'compatible','duplicate');let usages=0;for await(const e of f.gateway.stream(f.request()))if(e.type==='usage')usages++;assert.equal(usages,1);assert.equal(f.budget.ledger().filter(l=>l.kind==='SETTLE').length,1);});
test('stream consumer cancellation retains unknown cost',async t=>{const f=await setup(t,'compatible','slow-stream');for await(const e of f.gateway.stream(f.request()))if(e.type==='text')break;assert.equal(f.budget.balance(f.account.id).held,900);assert.equal(f.gateway.operations.list()[0]?.status,'UNKNOWN');});
test('stream without usage keeps text and unknown reservation',async t=>{const f=await setup(t,'compatible','missing');const events=[];for await(const e of f.gateway.stream(f.request()))events.push(e);assert(events.some(e=>e.type==='text'));assert.equal(f.gateway.operations.list()[0]?.status,'UNKNOWN');});

test('routing enforces project override, task allowlist, capabilities and fallback approval',()=>{
  const a=profile('a'),b={...profile('b','backup'),quality_rank:2};const base={...route('planner','a'),policy:'QUALITY_FIRST' as const,fallback:{allowed:true,profiles:['b'],requires_confirmation:true,reduced_confidence:true}};
  const registry=new ModelRegistry([profile(),a,b],[route(),base,{...route('builder','b'),project_id:'project'}]);
  assert.equal(registry.resolve('builder','other',undefined).profile.model_profile_id,'p');
  assert.equal(registry.resolve('builder','project',undefined).profile.model_profile_id,'b');
  assert.throws(()=>registry.resolve('planner','other',undefined),/confirmation/);
  assert.equal(registry.resolve('planner','other',undefined,{confirmed_fallback:true}).reduced_confidence,true);
  assert.throws(()=>registry.resolve('builder','project',undefined,{allowed_profiles:['a']}),/eligible/);
  assert.throws(()=>registry.resolve('builder','project',undefined,{unavailable_providers:['backup']}),/eligible/);
});
test('compatible endpoints reject unsafe URLs and redirects cannot select arbitrary upstream',()=>{for(const base_url of ['http://example.com','https://user:password@example.com','https://example.com?target=x'])assert.throws(()=>new HttpModelProvider({id:'p',kind:'compatible',protocol:'chat-completions',base_url,secret_ref:'env:X',capabilities:caps},()=>''));});

test('proxy credential binds attribution, rejects unauthenticated and arbitrary URL requests, meters raw SSE',async t=>{
  const f=await setup(t),token='fake-gateway-token',request=f.request();
  const proxy=new ModelMeteringProxy(f.gateway,[{sha256:hashGatewayCredential(token),binding:{project_id:request.project_id,plan_version_id:request.plan_version_id,task_id:request.task_id,attempt_id:request.attempt_id,role_id:request.role_id},model_profile_id:'p',allowed_model_ids:['api-model'],expires_at:'2099-01-01T00:00:00.000Z',revoked:false,max_input_tokens:200,max_output_tokens:100}],{max_bytes:1024,max_concurrency:2,timeout_ms:1000});
  const address=await proxy.listen();assert(address&&typeof address!=='string');t.after(()=>proxy.close());const url=`http://127.0.0.1:${address.port}/v1/chat/completions`;
  assert.equal((await fetch(url,{method:'POST',body:'{}'})).status,401);
  const body={model:'api-model',messages:[{role:'user',content:'hello'}],max_tokens:100,stream:true};
  assert.equal((await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({...body,target_url:'http://attacker'})})).status,400);
  assert.equal((await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({...body,role_id:'reviewer'})})).status,400);
  assert.equal((await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({...body,model:'unapproved'})})).status,403);
  assert.equal((await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({...body,max_tokens:101})})).status,403);
  assert.equal((await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:'x'.repeat(1025)})).status,413);
  const res=await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify(body)});assert.equal(res.status,200);const text=await res.text();assert(text.includes('data: [DONE]'));assert(text.includes('hello'));assert.equal(f.budget.balance(f.account.id).spent,270);assert.equal(f.journal.list()[0]?.role_id,'builder');
  const normal=await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({...body,stream:false})});assert.equal(normal.status,200);assert.equal((await normal.json() as {usage:{prompt_tokens:number}}).usage.prompt_tokens,100);assert.equal(f.budget.balance(f.account.id).spent,540);
});

test('two independent gateway processes compete for one shared SQLite project budget',async t=>{
  const f=await setup(t,'compatible','ok',1000);
  const configs=[0,1].map(i=>{const path=join(f.directory,`model-${i}.json`);writeFileSync(path,JSON.stringify({stamp:f.clock.now(),request:f.request(),base_url:f.provider.config.base_url}));return path;});
  const result=await Promise.all(configs.map(c=>modelChild(f.path,c)));assert(result.every(r=>r.code===0));assert.equal(result.filter(r=>r.out.trim()==='allowed').length,1);assert.equal(f.calls(),1);assert.equal(f.budget.balance(f.account.id).spent,270);assert.equal(f.budget.ledger().filter(l=>l.kind==='RESERVE').length,1);
});
for(const mode of ['crash-before','crash-after'])test(`gateway ${mode}: restart recovers unknown and cannot resend`,async t=>{
  const f=await setup(t),path=join(f.directory,'crash.json'),request=f.request();writeFileSync(path,JSON.stringify({stamp:f.clock.now(),request,base_url:f.provider.config.base_url}));
  const result=await modelChild(f.path,path,mode);assert.equal(result.code,mode==='crash-before'?42:43);assert.equal(f.calls(),mode==='crash-before'?0:1);
  f.clock.advance(20000);assert.equal(f.gateway.operations.recover(),1);const op=f.gateway.operations.list()[0];assert.equal(op?.status,'UNKNOWN');assert.equal(f.budget.balance(f.account.id).held,900);assert.equal(f.budget.unresolved()[0]?.actualCost,null);
  await assert.rejects(f.gateway.invoke(request),/Existing call/);await assert.rejects(async()=>f.gateway.operations.authorizeRetry(op!.id,'retry'));assert.equal((await f.gateway.operations.reconcile(op!.id,'manual')).status,'MANUAL_REVIEW');
});

for(const raw of [null,{}, {prompt_tokens:-1}, {prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:11}}, {prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:3}}, {prompt_tokens:10,completion_tokens:2,total_tokens:13,prompt_tokens_details:{cached_tokens:0}}])test(`usage refuses unbillable/inconsistent fields: ${JSON.stringify(raw)}`,async t=>{const f=await setup(t);const u=f.provider.normalizeUsage(raw);assert.notEqual(u.usage_status,'REPORTED');assert.equal(u.input_tokens===null?null:typeof u.input_tokens,u.input_tokens===null?null:'number');});
test('unsupported token dimensions stay visible and prevent incomplete settlement',async t=>{const f=await setup(t);const u=f.provider.normalizeUsage({prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:0,audio_tokens:5}});assert.equal(u.usage_status,'PARTIAL');assert.equal(u.other_token_categories['prompt_tokens_details.audio_tokens'],5);});
test('informational text_tokens do not block reported usage or settlement',async t=>{const f=await setup(t);const u=f.provider.normalizeUsage({prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:0,text_tokens:10}});assert.equal(u.usage_status,'REPORTED');assert.equal(u.other_token_categories['prompt_tokens_details.text_tokens'],undefined);});
test('DeepSeek conflicting cache counters cannot understate the billed input bucket',async t=>{const f=await setup(t,'deepseek');const base={prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_cache_hit_tokens:3,prompt_cache_miss_tokens:7,prompt_tokens_details:{cached_tokens:3}};assert.equal(f.provider.normalizeUsage(base).usage_status,'REPORTED');assert.equal(f.provider.normalizeUsage({...base,prompt_cache_miss_tokens:1}).usage_status,'PARTIAL');assert.equal(f.provider.normalizeUsage({...base,prompt_tokens_details:{cached_tokens:5}}).usage_status,'PARTIAL');});
test('agent self report cannot replace provider usage or settle its reservation',async t=>{const f=await setup(t,'compatible','missing');await f.gateway.invoke(f.request());const op=f.gateway.operations.list()[0]!;const usage={inputTokens:0,outputTokens:0,cachedTokens:0};const e=f.evidence.recorder('AGENT_SELF_REPORT','fake-agent').record({attemptId:op.attemptId!,operationId:op.id,evidenceType:'MODEL_USAGE_RECORD',content:{provider:op.provider,modelId:op.modelId,reservationId:op.reservationId,usage}},'self-report');assert.throws(()=>f.budget.settle(op.reservationId!,usage,e.id,'self-settle'),/trusted/);assert.equal(f.budget.unresolved()[0]?.actualCost,null);});
test('gateway records actual overrun and blocks next invocation',async t=>{const f=await setup(t);await f.gateway.invoke({...f.request(),estimated_input_tokens:1,max_output_tokens:1});assert.equal(f.budget.balance(f.account.id).spent,270);assert.equal(f.budget.balance(f.account.id).blocked,true);await assert.rejects(f.gateway.invoke(f.request()));assert.equal(f.calls(),1);});
test('database attribution is immutable and ledger settlement is append only',async t=>{const f=await setup(t);await f.gateway.invoke(f.request());assert.throws(()=>f.db.exec("UPDATE model_calls SET data=json_set(data,'$.role_id','attacker')"));assert.throws(()=>f.db.exec('DELETE FROM model_calls'));assert.throws(()=>f.db.exec('DELETE FROM budget_ledger_entries'));});
test('v4 database migrates without deleting existing rows or changing checksums',()=>{const db=openDatabase(':memory:');try{migrate(db,migrations.slice(0,4));new Core(new SqliteUnitOfWork(db),runtime).createProject({name:'migration-preserved',repositoryPath:'D:\\migration-fixture'},'migration-project');const rows=db.prepare('SELECT * FROM projects').all();const before=db.prepare('SELECT * FROM schema_migrations').all();migrate(db);assert.deepEqual(db.prepare('SELECT * FROM projects').all(),rows);assert.deepEqual(db.prepare('SELECT * FROM schema_migrations WHERE version<=4').all(),before);assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);}finally{db.close();}});
test('configuration rejects inline secrets',()=>{assert.throws(()=>parseModelConfig({providers:[{api_key:'not-permitted'}],profiles:[],routes:[]}));});
test('fixed routing cannot silently fallback and cost routing uses explicit estimates',()=>{const a=profile('a'),b=profile('b');const fixed=new ModelRegistry([a,b],[route('builder','a')]);assert.throws(()=>fixed.resolve('builder','x','b'),/approved/);const cost=new ModelRegistry([a,b],[{...route('builder','a'),policy:'COST_FIRST',fallback:{allowed:true,profiles:['b'],requires_confirmation:false,reduced_confidence:true}}]);assert.equal(cost.resolve('builder','x',undefined,{estimate:p=>p.model_profile_id==='a'?10:2,max_cost:5}).profile.model_profile_id,'b');});
test('tool definitions and result messages are translated through the neutral contract',async t=>{const f=await setup(t);await f.gateway.invoke({...f.request(),tools:[{name:'lookup',parameters:{type:'object',properties:{}}}],messages:[{role:'assistant',content:null,tool_calls:[{id:'call-1',name:'lookup',arguments:'{}'}]},{role:'tool',content:'result',tool_result_id:'call-1'}]});assert.equal((f.lastBody().tools as {type:string}[])[0]?.type,'function');assert.equal((f.lastBody().messages as {tool_call_id?:string}[])[1]?.tool_call_id,'call-1');});
test('slow stream delivers first text before settlement and consumer backpressure holds finalization',async t=>{const f=await setup(t,'compatible','slow-stream'),stream=f.gateway.stream(f.request());let event=await stream.next();while(!event.done&&event.value.type!=='text')event=await stream.next();assert(!event.done);assert.equal(f.budget.balance(f.account.id).held,900);await new Promise(r=>setTimeout(r,150));assert.equal(f.budget.balance(f.account.id).spent,0);while(!(await stream.next()).done){}assert.equal(f.budget.balance(f.account.id).spent,270);});


