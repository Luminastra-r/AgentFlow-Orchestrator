import { createHash } from 'node:crypto';
import { validateModelImages } from './model-images.js';
import { z } from 'zod';
import { ACCOUNTED_TOKEN_KEYS, readStandardUsage } from '../../domain/usage.js';
import { ModelProviderError, type ModelCapabilities, type ModelEvent, type ModelResponse, type ModelUsage, type Protocol } from '../../domain/model-gateway.js';
import type { ModelProvider, ProviderRequest } from '../../ports/model-provider.js';

const obj=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const num=(v:unknown):number|null=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:null;
export interface HttpProviderConfig {id:string;kind:'openai'|'deepseek'|'compatible';base_url:string;protocol:Protocol;secret_ref:string;capabilities:ModelCapabilities;allow_loopback_http?:boolean;accept_response_model?:readonly string[]}
export class HttpModelProvider implements ModelProvider {
  readonly id:string;readonly protocol:Protocol;readonly supportsSecurityBeforeSend=true;
  constructor(readonly config:HttpProviderConfig,private readonly secret:(ref:string)=>string|undefined) {
    this.id=config.id;this.protocol=config.protocol;
    const u=new URL(config.base_url);
    if(u.username||u.password||u.search||u.hash || (u.protocol!=='https:'&&!(config.allow_loopback_http&&u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname))))throw new ModelProviderError('INVALID_ENDPOINT',false);
  }
  credentialResolverBinding(){return this.secret;}
  securityContext(){return {origin:new URL(this.config.base_url).origin,fingerprint:createHash('sha256').update(JSON.stringify(this.config)).digest('hex')};}
  getCapabilities(){return {...this.config.capabilities};}
  normalizeError(e:unknown){return e instanceof ModelProviderError?e:new ModelProviderError('TRANSPORT_OR_PROTOCOL_UNKNOWN',true);}
  /** A router may answer with the canonical upstream id it actually served. Only ids
   * the operator declared are accepted; everything else stays MODEL_MISMATCH. */
  private acceptsModel(echo:string,requested:string):boolean{return echo===requested||(this.config.accept_response_model??[]).includes(echo);}
  normalizeUsage(raw:unknown):ModelUsage {
    const u=obj(raw), responses=this.protocol==='responses', standard=responses?null:readStandardUsage(u);
    const input=responses?num(u.input_tokens):standard!.input,output=responses?num(u.output_tokens):standard!.output;
    const cached=responses?num(obj(u.input_tokens_details).cached_tokens):standard!.cached;
    const reasoning=num(obj(u[responses?'output_tokens_details':'completion_tokens_details']).reasoning_tokens);
    const reportedTotal=responses?num(u.total_tokens):standard!.total;
    const total=reportedTotal??(input!==null&&output!==null?input+output:null);
    const totalConsistent=reportedTotal===null||(input!==null&&output!==null&&reportedTotal===input+output);
    const other:Record<string,number>={};
    const totals=responses?new Set(['input_tokens','output_tokens','prompt_tokens','completion_tokens','total_tokens','prompt_cache_hit_tokens','prompt_cache_miss_tokens']):ACCOUNTED_TOKEN_KEYS;
    for(const [category,value] of Object.entries(u))if(category.endsWith('_tokens')&&!totals.has(category)&&num(value)!==null)other[category]=value as number;
    for(const [section,details] of Object.entries(u))if(section.endsWith('_details'))for(const [category,value] of Object.entries(obj(details)))if(!['cached_tokens','reasoning_tokens','text_tokens'].includes(category)&&num(value)!==null)other[`${section}.${category}`]=value as number;
    const deepseekCacheConsistent=this.config.kind!=='deepseek'||
      ((u.prompt_cache_miss_tokens===undefined||(input!==null&&cached!==null&&num(u.prompt_cache_miss_tokens)===input-cached))&&
       (obj(u.prompt_tokens_details).cached_tokens===undefined||num(obj(u.prompt_tokens_details).cached_tokens)===cached));
    const valid=input!==null&&output!==null&&cached!==null&&cached<=input&&totalConsistent&&(reasoning===null||reasoning<=output)&&Object.values(other).every(n=>n===0)&&deepseekCacheConsistent;
    // Only numeric usage fields survive the evidence boundary. Provider strings may contain secrets.
    const clean=(o:Record<string,unknown>):Record<string,unknown>=>Object.fromEntries(Object.entries(o).filter(([k])=>/^[a-z_]*(tokens|details)$/.test(k)).flatMap(([k,v])=>num(v)!==null?[[k,v]]:v&&typeof v==='object'?[[k,clean(obj(v))]]:[]));
    return {input_tokens:input,output_tokens:output,total_tokens:total,cached_input_tokens:cached,reasoning_tokens:reasoning,
      other_token_categories:other,raw_usage:clean(u),usage_source:raw==null?'UNAVAILABLE':'PROVIDER_RESPONSE',
      usage_status:raw==null?'UNKNOWN':valid?'REPORTED':'PARTIAL'};
  }
  private body(r:ProviderRequest,stream:boolean) {
    try{validateModelImages(r.messages);}catch{throw new ModelProviderError('INVALID_IMAGE',false);}
    if(r.response_format==='json_object'&&!this.config.capabilities.json_object)throw new ModelProviderError('UNSUPPORTED_FORMAT',false);
    if(this.protocol==='responses'&&r.messages.some(m=>m.reasoning_context!==undefined))throw new ModelProviderError('UNSUPPORTED_RESPONSES_REASONING',false);
    if(this.protocol==='responses'&&(r.stop_sequences||r.messages.some(m=>Array.isArray(m.content))))throw new ModelProviderError('UNSUPPORTED_RESPONSES_CONTENT',false);
    if(this.protocol==='responses'&&(r.tools?.length||r.messages.some(m=>m.role==='tool'||m.tool_calls?.length)))throw new ModelProviderError('UNSUPPORTED_RESPONSES_TOOLS',false);
    const common={model:r.requested_model,stream,...(r.top_p===undefined?{}:{top_p:r.top_p}),...(r.stop_sequences?{stop:r.stop_sequences}:{}),...(r.temperature===undefined?{}:{temperature:r.temperature})};
    return this.protocol==='responses'?{...common,input:r.messages,max_output_tokens:r.max_output_tokens,store:false,...(r.response_format==='json_object'?{text:{format:{type:'json_object'}}}:{})}:
      {...common,messages:r.messages.map(m=>({role:m.role,content:Array.isArray(m.content)?m.content.map(c=>c.type==='text'?{type:'text',text:c.text}:{type:'image_url',image_url:{url:c.url}}):m.content,...(m.tool_result_id?{tool_call_id:m.tool_result_id}:{}),...(m.reasoning_context?{reasoning_content:m.reasoning_context}:{}),...(m.tool_calls?{tool_calls:m.tool_calls.map(c=>({id:c.id,type:'function',function:{name:c.name,arguments:c.arguments}}))}:{})})),
        ...(r.tools?{tools:r.tools.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.parameters}}))}:{}),...(r.tool_policy?{tool_choice:r.tool_policy}:{}),
        max_tokens:r.max_output_tokens,...(stream&&this.config.capabilities.streaming_usage?{stream_options:{include_usage:true}}:{}),...(r.response_format==='json_object'?{response_format:{type:'json_object'}}:{})};
  }
  private async open(r:ProviderRequest,stream:boolean,signal:AbortSignal) {
    const body=JSON.stringify(this.body(r,stream)),key=this.secret(this.config.secret_ref);
    if(!key)throw new ModelProviderError('SECRET_UNAVAILABLE',false);
    if(signal.aborted)throw new ModelProviderError('CANCELLED_UNSENT',false);
    try{r.beforeSend?.();}catch{throw new ModelProviderError('SECURITY_PERMIT_REJECTED',false);}
    let response:Response;
    try {response=await fetch(`${this.config.base_url.replace(/\/$/,'')}/${this.protocol==='responses'?'responses':'chat/completions'}`,{method:'POST',redirect:'error',headers:{'Authorization':`Bearer ${key}`,'Content-Type':'application/json','Connection':'close'},body,signal});}
    catch {throw new ModelProviderError(signal.aborted?'TIMEOUT_OR_CANCEL_UNKNOWN':'TRANSPORT_UNKNOWN',true);}
    if(!response.ok){await response.body?.cancel();throw new ModelProviderError(response.status===401?'AUTHENTICATION':response.status===429?'RATE_LIMIT':response.status>=500?'UNAVAILABLE':response.status===404?'MODEL_OR_ENDPOINT_NOT_FOUND':'INVALID_REQUEST',true,response.status);}
    r.observe?.('ACKNOWLEDGED',response.headers.get('x-request-id')?this.safeId(response.headers.get('x-request-id')!):null);
    return response;
  }
  private response(r:ProviderRequest,v:unknown,headerId:string|null):ModelResponse {
    const b=obj(v);if(typeof b.id!=='string'||typeof b.model!=='string'||!this.acceptsModel(b.model,r.requested_model))throw new ModelProviderError('INVALID_RESPONSE',true);
    let content='',finish='';
    if(this.protocol==='responses') {
      if(!Array.isArray(b.output)||!['completed','incomplete'].includes(String(b.status)))throw new ModelProviderError('INVALID_RESPONSE',true);
      for(const item of b.output)for(const part of Array.isArray(obj(item).content)?obj(item).content as unknown[]:[])if(obj(part).type==='output_text')content+=z.string().parse(obj(part).text);
      finish=String(b.status);
    }else {const c=obj((b.choices as unknown[]|undefined)?.[0]);content=z.string().nullable().parse(obj(c.message).content)??'';finish=z.string().parse(c.finish_reason);}
    const message=obj(obj((b.choices as unknown[]|undefined)?.[0]).message);
    const calls=Array.isArray(message.tool_calls)?message.tool_calls.map(c=>({id:z.string().parse(obj(c).id),name:z.string().parse(obj(obj(c).function).name),arguments:z.string().parse(obj(obj(c).function).arguments)})):undefined;
    const reasoning=message.reasoning_content===undefined?undefined:z.string().parse(message.reasoning_content);
    return {request_id:r.request_id,provider_request_id:this.safeId(headerId??b.id),provider_id:this.id,model_id:b.model,response_content:content,finish_reason:finish,usage:this.normalizeUsage(b.usage),response_timestamp:new Date().toISOString(),raw_response_evidence:null,...(calls?{response_tool_calls:calls}:{}),...(reasoning===undefined?{}:{response_reasoning_context:reasoning})};
  }
  private safeId(value:string):string {const key=this.secret(this.config.secret_ref);return key&&value.includes(key)?'[REDACTED]':value.slice(0,256).replace(/Bearer\s+\S+/gi,'[REDACTED]');}
  async invoke(r:ProviderRequest,external?:AbortSignal) {
    const signal=external?AbortSignal.any([external,AbortSignal.timeout(r.timeout)]):AbortSignal.timeout(r.timeout);
    try {const res=await this.open(r,false,signal);if(!res.body)throw new ModelProviderError('EMPTY_RESPONSE',true);const reader=res.body.getReader(),parts:Uint8Array[]=[];let size=0;try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>4*1024*1024)throw new ModelProviderError('RESPONSE_LIMIT',true);parts.push(part.value);}}finally{await reader.cancel().catch(()=>{});}const response=this.response(r,JSON.parse(Buffer.concat(parts).toString('utf8')),res.headers.get('x-request-id'));r.observe?.('RUNNING',response.provider_request_id);if(response.usage.usage_source==='PROVIDER_RESPONSE')r.observe?.('USAGE',response.provider_request_id);return response;}
    catch(e){throw this.normalizeError(e);}
  }
  async *stream(r:ProviderRequest,external?:AbortSignal):AsyncGenerator<ModelEvent> {
    if(!this.config.capabilities.streaming)throw new ModelProviderError('UNSUPPORTED_STREAM',false);
    const local=new AbortController(),signal=AbortSignal.any([local.signal,AbortSignal.timeout(r.timeout),...(external?[external]:[])]);
    let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    try {
      const res=await this.open(r,true,signal);if(!res.body)throw new ModelProviderError('EMPTY_STREAM',true);
      reader=res.body.getReader();const decoder=new TextDecoder();const headerId=res.headers.get('x-request-id');let observedData=false,observedUsage=false;let buffer='',terminal=false,usage=this.normalizeUsage(null),id=headerId,model=r.requested_model,finish='unknown',usageKey='';
      while(true){const chunk=await reader.read();if(chunk.done)break;
        yield {type:'wire',bytes:chunk.value};buffer=(buffer+decoder.decode(chunk.value,{stream:true})).replace(/\r\n/g,'\n');
        if(buffer.length>1024*1024)throw new ModelProviderError('STREAM_FRAME_LIMIT',true);
        let boundary:number;
        while((boundary=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);const data=frame.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!data)continue;
          if(data==='[DONE]'){terminal=true;continue;}
          const b=obj(JSON.parse(data));if(b.error||b.type==='error'||b.type==='response.failed')throw new ModelProviderError('PROVIDER_STREAM_ERROR',true);
          if(!headerId&&typeof b.id==='string')id=b.id;if(typeof b.model==='string'){if(!this.acceptsModel(b.model,r.requested_model))throw new ModelProviderError('MODEL_MISMATCH',true);model=b.model;}
          let raw=b.usage;if(!observedData&&((b.type==='response.output_text.delta'&&typeof b.delta==='string')||(Array.isArray(b.choices)&&b.choices.some(c=>{const d=obj(obj(c).delta);return typeof d.content==='string'||Array.isArray(d.tool_calls)||typeof d.reasoning_content==='string';})))){observedData=true;r.observe?.('RUNNING',id?this.safeId(id):null);}
          if(this.protocol==='responses'){
            if(b.type==='response.output_text.delta')yield {type:'text',text:z.string().parse(b.delta)};
            if(b.type==='response.completed'||b.type==='response.incomplete'){const response=obj(b.response);if(response.model!==model)throw new ModelProviderError('MODEL_MISMATCH',true);if(!headerId)id=z.string().parse(response.id);raw=response.usage;terminal=true;finish=String(response.status);}
          }else {for(const choice of Array.isArray(b.choices)?b.choices:[]){const c=obj(choice),d=obj(c.delta);if(typeof d.content==='string')yield {type:'text',text:d.content};if(typeof c.finish_reason==='string')finish=c.finish_reason;}}
          if(raw!=null){if(!observedUsage){observedUsage=true;r.observe?.('USAGE',id?this.safeId(id):null);}const next=this.normalizeUsage(raw),key=JSON.stringify(next);if(usageKey&&key!==usageKey)throw new ModelProviderError('CONFLICTING_USAGE',true);if(key!==usageKey){usage=next;usageKey=key;yield {type:'usage',usage};}}
        }
      }
      if(!terminal||buffer.trim()||finish==='unknown'||!id)throw new ModelProviderError('TRUNCATED_STREAM',true);
      yield {type:'complete',response:{request_id:r.request_id,provider_request_id:id?this.safeId(id):null,provider_id:this.id,model_id:model,response_content:'',finish_reason:finish,usage,response_timestamp:new Date().toISOString(),raw_response_evidence:null}};
    }catch(e){throw this.normalizeError(e);}finally{local.abort();await reader?.cancel().catch(()=>{});}
  }
}

export class OpenAIProvider extends HttpModelProvider {
  constructor(id:string,secret_ref:string,resolveSecret:(ref:string)=>string|undefined,capabilities:ModelCapabilities){super({id,secret_ref,kind:'openai',protocol:'responses',base_url:'https://api.openai.com/v1',capabilities},resolveSecret);}
}
export class DeepSeekProvider extends HttpModelProvider {
  constructor(id:string,secret_ref:string,resolveSecret:(ref:string)=>string|undefined,capabilities:ModelCapabilities){super({id,secret_ref,kind:'deepseek',protocol:'chat-completions',base_url:'https://api.deepseek.com',capabilities},resolveSecret);}
}

