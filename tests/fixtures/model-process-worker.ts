import { readFileSync } from 'node:fs';
import { ModelGateway, ModelRegistry, HttpModelProvider, SqliteModelJournal, ExecutionKernel, EvidenceService, LocalEvidenceFiles, BudgetService, SqliteExecutionStore, openDatabase, migrate, runtime, type ModelRequest } from '../../src/index.js';
const [path,configPath,mode]=process.argv.slice(2);if(!path||!configPath)throw Error('arguments');
const config=JSON.parse(readFileSync(configPath,'utf8')) as {stamp:string;request:ModelRequest;base_url:string};
const db=openDatabase(path,10000);migrate(db);
const kernel=new ExecutionKernel(new SqliteExecutionStore(db),{...runtime,now:()=>config.stamp}),evidence=new EvidenceService(kernel,new LocalEvidenceFiles(`${path}.evidence`)),budget=new BudgetService(kernel,evidence);
const caps={streaming:true,streaming_usage:true,json_object:true,reasoning:true};
const provider=new HttpModelProvider({id:'provider',kind:'compatible',protocol:'chat-completions',base_url:config.base_url,secret_ref:'env:FAKE',capabilities:caps,allow_loopback_http:true},()=>{if(mode==='crash-before')process.exit(42);return 'fake-test-key';});
if(mode==='crash-after'){const original=provider.invoke.bind(provider);provider.invoke=async(r,s)=>{await original(r,s);process.exit(43);};}
if(['crash-ACKNOWLEDGED','crash-RUNNING','crash-USAGE'].includes(mode??'')){const original=provider.invoke.bind(provider);provider.invoke=(r,s)=>{const observe=r.observe;r.observe=(phase,id)=>{observe?.(phase,id);if(mode===`crash-${phase}`)process.exit(44);};return original(r,s);};}
const registry=new ModelRegistry([{model_profile_id:'p',provider_id:'provider',display_name:'Display',model_alias:'alias',provider_model_id:'api-model',api_protocol:'chat-completions',capabilities:caps,pricing_profile_id:'fake-v1',enabled:true,quality_rank:1,timeout_policy:{max_ms:10000},retry_policy:{max_attempts:1}}],[{role_id:'builder',model_profile_id:'p',policy:'FIXED_MODEL',fallback:{allowed:false,profiles:[],requires_confirmation:false,reduced_confidence:false}}]);
const gateway=new ModelGateway(kernel,evidence,budget,registry,[provider],new SqliteModelJournal(db));
try{await gateway.invoke(config.request);console.log('allowed');}catch{console.log('rejected');}finally{db.close();}
