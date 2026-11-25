import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@earendil-works/pi-ai';
import { setup } from '../fixtures/model-helpers.js';
import { FakeDshRuntime } from '../fixtures/fake-dsh-runtime.js';
import { ModelMeteringProxy, hashGatewayCredential, type GatewayCredential } from '../../src/index.js';

async function connect(f:Awaited<ReturnType<typeof setup>>,roles=['builder']){
  const credentials:GatewayCredential[]=roles.map(role=>{const r=f.request(role);return {sha256:hashGatewayCredential(`fake-${role}`),binding:{project_id:r.project_id,plan_version_id:r.plan_version_id,task_id:r.task_id,attempt_id:r.attempt_id,role_id:role},model_profile_id:'p',allowed_model_ids:['api-model'],expires_at:'2099-01-01T00:00:00.000Z',revoked:false,max_output_tokens:100,max_input_tokens:200};});
  const proxy=new ModelMeteringProxy(f.gateway,credentials,{max_bytes:8*1024*1024,max_concurrency:8,timeout_ms:1000});const address=await proxy.listen();assert(address&&typeof address!=='string');
  return {proxy,runtime:(role='builder')=>new FakeDshRuntime(`http://127.0.0.1:${address.port}/v1`,`fake-${role}`)};
}
const prompt=():Context=>({systemPrompt:'System instruction',messages:[{role:'user',content:'Fake coding request',timestamp:0}]});
async function settled(f:Awaited<ReturnType<typeof setup>>,count:number){for(let i=0;i<100;i++){if(f.budget.ledger().filter(l=>l.kind==='SETTLE').length===count)return;await delay(10);}assert.fail('Proxy did not finish settlement');}
test('actual patched pi-ai SDK streams text and preserves final usage through proxy',async t=>{const f=await setup(t),c=await connect(f);t.after(()=>c.proxy.close());const result=await c.runtime().call(prompt());assert.equal(result.stopReason,'stop');assert.equal(result.usage.output,20);assert.equal(result.usage.cacheRead,30);await settled(f,1);assert.equal(f.budget.balance(f.account.id).spent,270);assert(f.gateway.operations.list()[0]?.firstTokenAt);});
test('actual SDK function tool call and tool result replay make independent billed operations',async t=>{const f=await setup(t,'compatible','tools'),c=await connect(f);t.after(()=>c.proxy.close());const context=prompt();context.tools=[{name:'lookup',description:'Fake lookup',parameters:{type:'object',properties:{q:{type:'string'}},required:['q']}}];const first=await c.runtime().call(context);assert.equal(first.stopReason,'toolUse');const call=first.content.find(c=>c.type==='toolCall');assert(call?.type==='toolCall');assert.deepEqual(call.arguments,{q:'fake'});context.messages.push(first,{role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{type:'text',text:'Fake result'}],isError:false,timestamp:0});const last=await c.runtime().call(context);assert.equal(last.stopReason,'stop');await settled(f,2);assert.equal(f.calls(),2);assert.equal(f.budget.balance(f.account.id).spent,540);});
test('actual SDK image parts stay images and are sent with MIME data URLs',async t=>{const f=await setup(t),c=await connect(f);t.after(()=>c.proxy.close());const context=prompt();context.messages=[{role:'user',timestamp:0,content:[{type:'text',text:'Inspect fake image'},{type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1kAAAAASUVORK5CYII='}]}];await c.runtime().call(context);await settled(f,1);assert(JSON.stringify(f.lastBody().messages).includes('data:image/png;base64,'));});
test('Project A: 17 real SDK POSTs cover roles, children, compaction and explicit retry without double settlement',async t=>{
  const f=await setup(t,'compatible','ok',100000,true),roles=['project-manager','planner','builder'],c=await connect(f,roles);t.after(()=>c.proxy.close());
  const counts=[['project-manager','main',2],['planner','main',3],['builder','main',5],['builder','child',4],['builder','compaction',2],['builder','retry',1]] as const;
  for(const [role,path,count] of counts)for(let i=0;i<count;i++)await c.runtime(role).call({systemPrompt:`Fake ${path}`,messages:[{role:'user',content:`${path} ${i}`,timestamp:0}]});
  await settled(f,17);assert.equal(f.calls(),17);assert.equal(f.journal.list().length,17);assert.equal(new Set(f.journal.list().map(c=>c.operation_id)).size,17);assert.equal(f.budget.balance(f.account.id).spent,17*270);assert.equal(f.budget.balance(f.account.id).held,0);
  for(const role of roles){const calls=f.journal.list().filter(c=>c.role_id===role);assert.equal(calls.length,role==='project-manager'?2:role==='planner'?3:12);for(const call of calls){assert.equal(call.project_id,f.project.id);assert.equal(call.task_id,f.request(role).task_id);assert.equal(call.attempt_id,f.request(role).attempt_id);assert(call.usage?.usage_status==='REPORTED');}}
});
for(const mode of ['missing','lost','http-503'])test(`actual SDK ${mode} exposes unknown liability without hidden retry`,async t=>{const f=await setup(t,'compatible',mode),c=await connect(f);t.after(()=>c.proxy.close());try{await c.runtime().call(prompt());}catch{}for(let i=0;i<100&&f.gateway.operations.list()[0]?.status!=='UNKNOWN';i++)await delay(10);assert.equal(f.calls(),1);assert.equal(f.budget.balance(f.account.id).held,900);assert.equal(f.budget.unresolved()[0]?.actualCost,null);});
test('SDK background/title/subagent/resume paths and multi-role concurrent requests share the same metering boundary',async t=>{const f=await setup(t,'compatible','ok',100000,true),c=await connect(f,['project-manager','planner','builder']);t.after(()=>c.proxy.close());await Promise.all(['project-manager','planner','builder'].map(role=>c.runtime(role).call(prompt())));for(const path of ['background','title','subagent','resume','summary'])await c.runtime().call({systemPrompt:path,messages:[{role:'user',content:path,timestamp:0}]});await settled(f,8);assert.equal(f.calls(),8);assert.equal(f.budget.balance(f.account.id).spent,2160);});
test('SDK proxy absence fails closed without sending upstream',async t=>{const f=await setup(t),c=await connect(f);const sdk=c.runtime();await c.proxy.close();await assert.rejects(sdk.call(prompt()));assert.equal(f.calls(),0);assert.equal(f.journal.list().length,0);});

test('non-streaming Chat proxy preserves reasoning context for the following model turn',async t=>{
  const f=await setup(t,'compatible','reasoning'),c=await connect(f);t.after(()=>c.proxy.close());
  const address=c.proxy.server.address();assert(address&&typeof address!=='string');
  const url=`http://127.0.0.1:${address.port}/v1/chat/completions`;
  const send=(messages:unknown[])=>fetch(url,{method:'POST',headers:{Authorization:'Bearer fake-builder','Content-Type':'application/json'},body:JSON.stringify({model:'api-model',messages,max_tokens:100})});
  const first=await send([{role:'user',content:'Fake request'}]);assert.equal(first.status,200);
  const result=await first.json() as {choices:{message:{role:string;content:string;reasoning_content:string}}[]};
  assert.equal(result.choices[0]!.message.reasoning_content,'Fake reasoning context');
  const second=await send([result.choices[0]!.message,{role:'user',content:'Continue'}]);assert.equal(second.status,200);await second.text();
  assert.equal((f.lastBody().messages as {reasoning_content?:string}[])[0]!.reasoning_content,'Fake reasoning context');
  await settled(f,2);assert.equal(f.budget.balance(f.account.id).spent,540);
});

test('proxy refuses a shared credential digest bound to different roles',async t=>{
  const f=await setup(t),r=f.request();
  const credential:GatewayCredential={sha256:hashGatewayCredential('fake-shared'),binding:{project_id:r.project_id,plan_version_id:r.plan_version_id,task_id:r.task_id,attempt_id:r.attempt_id,role_id:r.role_id},model_profile_id:'p',allowed_model_ids:['api-model'],expires_at:'2099-01-01T00:00:00.000Z',revoked:false,max_input_tokens:200,max_output_tokens:100};
  assert.throws(()=>new ModelMeteringProxy(f.gateway,[credential,{...credential,binding:{...credential.binding,role_id:'planner'}}]),/AMBIGUOUS_GATEWAY_CREDENTIAL/);
  assert.equal(f.calls(),0);
});
