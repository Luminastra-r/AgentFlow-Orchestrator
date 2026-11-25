// Real pi-ai protocol implementation, pinned to the DSH lock and official patch.
// This does not instantiate the Harness application or its agents.
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import type { Context, Model } from '@earendil-works/pi-ai';
export class FakeDshRuntime {
  readonly model:Model<'openai-completions'>;
  constructor(baseUrl:string,readonly token:string){this.model={id:'api-model',name:'Fake SDK model',api:'openai-completions',provider:'fake-dsh',baseUrl,reasoning:false,input:['text','image'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:4096,compat:{supportsStore:false,supportsUsageInStreaming:true,supportsStrictMode:false,maxTokensField:'max_tokens',supportsReasoningEffort:false}};}
  async call(context:Context,signal?:AbortSignal){
    const events=streamSimple(this.model,normalizeContext(context),{apiKey:this.token,maxTokens:100,maxRetries:0,...(signal?{signal}:{})});
    for await(const event of events)if(event.type==='error')throw Error(event.error.errorMessage??'SDK_ERROR');
    return events.result();
  }
}
