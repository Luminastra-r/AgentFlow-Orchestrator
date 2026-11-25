import { createServer, type Server } from 'node:http';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { listenOnSafePort } from './safe-listen.js';
import { z } from 'zod';
import type { ModelGateway } from '../../application/model-gateway.js';
import type { ModelRequest } from '../../domain/model-gateway.js';

export interface GatewayCredential {
  sha256:string; binding:Pick<ModelRequest,'project_id'|'plan_version_id'|'task_id'|'attempt_id'|'role_id'>;
  model_profile_id:string;allowed_model_ids:string[];expires_at:string;revoked:boolean;
  max_output_tokens:number;max_input_tokens:number;session_id?:string;
}
export const hashGatewayCredential=(token:string)=>createHash('sha256').update(token).digest('hex');
const toolCall=z.strictObject({id:z.string(),type:z.literal('function'),function:z.strictObject({name:z.string(),arguments:z.string()})});
const content=z.union([z.string(),z.array(z.union([z.strictObject({type:z.literal('text'),text:z.string()}),z.strictObject({type:z.literal('image_url'),image_url:z.strictObject({url:z.string(),detail:z.literal('auto').optional()})})]))]).nullable();
const bodySchema=z.strictObject({model:z.string(),messages:z.array(z.strictObject({role:z.enum(['system','developer','user','assistant','tool']),content,name:z.string().optional(),tool_call_id:z.string().optional(),reasoning_content:z.string().optional(),tool_calls:z.array(toolCall).optional()})).min(1),
  tools:z.array(z.strictObject({type:z.literal('function'),function:z.strictObject({name:z.string(),description:z.string().optional(),parameters:z.record(z.string(),z.json())})})).optional(),tool_choice:z.enum(['auto','none','required']).optional(),
  max_tokens:z.number().int().positive().optional(),max_completion_tokens:z.number().int().positive().optional(),store:z.literal(false).optional(),top_p:z.number().min(0).max(1).optional(),stop:z.union([z.string(),z.array(z.string()).max(16)]).optional(),stream:z.boolean().default(false),temperature:z.number().min(0).max(2).optional(),stream_options:z.strictObject({include_usage:z.boolean()}).optional(),response_format:z.strictObject({type:z.enum(['text','json_object'])}).optional()});
/** Declared Chat subset; images require profile opt-in and unknown extensions fail closed. */
export class ModelMeteringProxy {
  readonly server:Server;private active=0;
  private readonly inspectCredentials:()=>{fingerprint:string;bindings:Omit<GatewayCredential,'sha256'>[]};
  credentialMapping(){return this.inspectCredentials();}
  constructor(readonly gateway:ModelGateway,credentials:readonly GatewayCredential[],readonly limits={max_bytes:1024*1024,max_concurrency:8,timeout_ms:60000}) {
    if(new Set(credentials.map(c=>c.sha256)).size!==credentials.length)throw Error('AMBIGUOUS_GATEWAY_CREDENTIAL');
    this.inspectCredentials=()=>({fingerprint:createHash('sha256').update(JSON.stringify(credentials)).digest('hex'),bindings:credentials.map(({sha256,...binding})=>structuredClone(binding))});
    this.server=createServer(async(req,res)=>{
      res.setHeader('Connection','close');const controller=new AbortController();const timer=setTimeout(()=>{controller.abort();if(!req.complete)req.destroy();},limits.timeout_ms);
      req.once('aborted',()=>controller.abort());res.once('close',()=>{if(!res.writableEnded)controller.abort();});
      let counted=false;
      try{
        if(req.method==='GET'&&req.url==='/healthz'){res.writeHead(200,{'Content-Type':'application/json'}).end('{"status":"HEALTHY","scope":"LOCAL_PROXY"}');return;}
        if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
        const token=req.headers.authorization?.replace(/^Bearer /,'')??'',digest=Buffer.from(hashGatewayCredential(token),'hex');
        const credential=credentials.find(c=>/^[a-f0-9]{64}$/.test(c.sha256)&&timingSafeEqual(Buffer.from(c.sha256,'hex'),digest));
        if(!credential||credential.revoked||credential.expires_at<=new Date().toISOString()){res.writeHead(401).end();return;}
        if(this.active>=limits.max_concurrency){res.writeHead(429).end();return;}this.active++;counted=true;
        const chunks:Buffer[]=[];let size=0;
        for await(const chunk of req){size+=Buffer.byteLength(chunk);if(size>limits.max_bytes){res.writeHead(413).end();return;}chunks.push(Buffer.from(chunk));}
        const b=bodySchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        for(const m of b.messages)if(m.name&&(!b.messages.some(a=>a.tool_calls?.some(c=>c.id===m.tool_call_id&&c.function.name===m.name))))throw Error('TOOL_NAME_MISMATCH');
        const maxTokens=b.max_tokens??b.max_completion_tokens;if(!maxTokens||(b.max_tokens!==undefined&&b.max_completion_tokens!==undefined))throw Error('OUTPUT_CAP_REQUIRED');
        if(!credential.allowed_model_ids.includes(b.model)||maxTokens>credential.max_output_tokens){res.writeHead(403).end();return;}
        const profile=gateway.registry.profiles.find(p=>p.model_profile_id===credential.model_profile_id);
        if(!profile||profile.api_protocol!=='chat-completions'||profile.provider_model_id!==b.model){res.writeHead(403).end();return;}
        // No tokenizer is claimed: credential supplies an explicit conservative reservation upper bound.
        const input:ModelRequest={...credential.binding,...(credential.session_id?{session_id:credential.session_id}:{}),request_id:randomUUID(),gateway_credential_id:credential.sha256,model_profile_id:profile.model_profile_id,messages:b.messages.map(m=>({role:m.role,content:Array.isArray(m.content)?m.content.map(c=>c.type==='text'?{type:'text' as const,text:c.text}:{type:'image' as const,url:c.image_url.url}):m.content,...(m.tool_call_id?{tool_result_id:m.tool_call_id}:{}),...(m.reasoning_content?{reasoning_context:m.reasoning_content}:{}),...(m.tool_calls?{tool_calls:m.tool_calls.map(c=>({id:c.id,...c.function}))}:{})})),...(b.tools?{tools:b.tools.map(t=>({name:t.function.name,parameters:t.function.parameters,...(t.function.description?{description:t.function.description}:{})}))}:{}),...(b.tool_choice?{tool_policy:b.tool_choice}:{}),max_output_tokens:maxTokens,...(b.top_p===undefined?{}:{top_p:b.top_p}),...(b.stop===undefined?{}:{stop_sequences:typeof b.stop==='string'?[b.stop]:b.stop}),estimated_input_tokens:credential.max_input_tokens,response_format:b.response_format?.type??'text',timeout:limits.timeout_ms,...(b.temperature===undefined?{}:{temperature:b.temperature})};
        if(b.stream){
          for await(const event of gateway.stream(input,{allowed_profiles:[profile.model_profile_id],credential_guard:()=>{if(credential.revoked||credential.expires_at<=new Date().toISOString())throw Error('CREDENTIAL_REVOKED');}},controller.signal))if(event.type==='wire'){
            if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
            if(!res.write(event.bytes))await Promise.race([once(res,'drain'),once(controller.signal,'abort').then(()=>{throw Error('ABORTED');})]);
          }
          res.end();
        }else{
          const r=await gateway.invoke(input,{allowed_profiles:[profile.model_profile_id],credential_guard:()=>{if(credential.revoked||credential.expires_at<=new Date().toISOString())throw Error('CREDENTIAL_REVOKED');}},controller.signal),u=r.usage;
          res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({id:r.provider_request_id,object:'chat.completion',created:Math.floor(Date.now()/1000),model:r.model_id,choices:[{index:0,message:{role:'assistant',content:r.response_content,...(r.response_reasoning_context===undefined?{}:{reasoning_content:r.response_reasoning_context}),...(r.response_tool_calls?{tool_calls:r.response_tool_calls.map(c=>({id:c.id,type:'function',function:{name:c.name,arguments:c.arguments}}))}:{})},finish_reason:r.finish_reason}],usage:u.usage_status==='REPORTED'?{prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,total_tokens:u.total_tokens,prompt_tokens_details:{cached_tokens:u.cached_input_tokens},completion_tokens_details:{reasoning_tokens:u.reasoning_tokens}}:null}));
        }
      }catch{if(!res.headersSent)res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Gateway rejected or could not establish request outcome"}}');else res.destroy();}
      finally{clearTimeout(timer);if(counted)this.active--;}
    });
    this.server.requestTimeout=limits.timeout_ms;this.server.headersTimeout=Math.min(limits.timeout_ms,10000);this.server.maxHeadersCount=32;
  }
  async listen(port=0){return listenOnSafePort(this.server,'127.0.0.1',port);}
  async close(){this.server.closeAllConnections();await new Promise<void>((resolve,reject)=>this.server.close(e=>e?reject(e):resolve()));}
}


