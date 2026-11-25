import type { TestContext } from 'node:test';
import { writeFileSync,mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { composeRuntimeHost,type RuntimeHost,type ModelRequest } from '../../src/index.js';
import { setup } from './model-helpers.js';
import { nativeRuntime,secureRuntime } from './runtime-hardening-helpers.js';

/** Uses real composition, local HTTP transport, durable health jobs and application services. */
export async function runtimeHostHarness(t:TestContext,mode='ok'){
  let cleanupHost:RuntimeHost|undefined;t.after(async()=>{await cleanupHost?.shutdown();});
  const f=await setup(t,'compatible',mode),s=secureRuntime(f),n=nativeRuntime(f.directory);
  await s.host.shutdown();
  const patch=join(n.bundle,'cordis.patch.yml');
  writeFileSync(patch,'- insert:\n    - id: native\n      name: fake-plugin\n      config: {capabilities: []}\n');
  const schema=join(n.plugin,'schema.json'),declaration=join(n.plugin,'permissions.json');
  writeFileSync(schema,JSON.stringify({type:'object',properties:{capabilities:{type:'array',maxItems:0}},required:['capabilities'],additionalProperties:false}));
  writeFileSync(declaration,JSON.stringify({capabilities:[]}));
  const host=composeRuntimeHost({db:f.db,projectId:f.project.id,runtimeProfileId:'native-fake',evidenceRoot:join(f.directory,'native-evidence'),authorizedRoots:[f.directory],modelRegistry:f.gateway.registry,providers:[f.provider],scope:'FAKE_HOST',adopt:{core:f.core,kernel:f.kernel,evidence:f.evidence,attempts:f.attempts,budget:f.budget,executionGate:f.gate,security:s.service}});
  cleanupHost=host;
  const address=await host.proxy.listen();if(!address||typeof address==='string')throw Error('Proxy address missing');
  s.policy.proxy_url=`http://127.0.0.1:${address.port}/v1`;s.policy.destinations[0]!.port=address.port;
  s.policy.components.push({component_name:'fake-plugin',component_type:'NATIVE_PLUGIN',version:'1.0.0',executable:null,entrypoint:join(n.plugin,'index.js'),adapter_id:null,permission_scope:[],declared_network_access:[],declared_model_access:[],calls_model:false,creates_subprocess:false,accesses_network:false,accesses_filesystem:false,calls_agents:false,direct_provider:false,through_proxy:false,verification_status:'VERIFIED'});
  const configure=():void=>{s.service.configure(f.project.id,'native-fake','STRICT',s.policy);};
  configure();
  const resources=[{component_name:'fake-plugin',schema_path:schema,declaration_path:declaration}];
  const prepare=()=>host.prepareNative(n.input,resources);
  const prepared=prepare();
  async function health(){host.monitor.schedule(f.project.id);for(let i=0;i<50;i++)if(!host.components.eventEngine!.tick('fake-health'))break;await host.monitor.runPending();}
  await health();
  const assess=()=>s.service.assess(f.project.id),assessment=assess();
  const contract=()=>({project_id:f.project.id,runtime_profile_id:'native-fake',execution_mode:'UNATTENDED' as const,security_mode:'STRICT' as const,host_assembly_proof_id:s.service.history<{id:string}>('runtime-completeness',f.project.id).at(-1)!.id,inventory_snapshot_id:s.service.history<{id:string}>('inventory',f.project.id).at(-1)!.id,assessment_id:s.service.history<{id:string}>('assessment',f.project.id).at(-1)!.id,policy_version:s.policy.version,model_routing_version:f.kernel.runtime.hash({profiles:host.modelGateway.registry.profiles,routes:host.modelGateway.registry.routes}),credential_mapping_version:s.policy.credential_mapping_hash,approved_at:new Date().toISOString(),expires_at:new Date(Date.now()+15000).toISOString()});
  const shadow=()=>{const path=join(n.profile,'node_modules','fake-plugin');mkdirSync(path,{recursive:true});writeFileSync(join(path,'package.json'),JSON.stringify({name:'fake-plugin',version:'2.0.0',main:'index.js'}));writeFileSync(join(path,'index.js'),'export const changed=true;');};
  async function launchAndInvoke(){
    const plan=f.core.createPlan(f.project.id,'Native host plan','native-plan');const version=f.core.createVersion(plan.id,null,f.version.snapshot,'native-v2');f.core.approveVersion(version.id,1,version.contentHash,'owner','native-approve');
    const started=host.launcher.start(contract(),version.id,null,'native-launch');
    for(let i=0;i<100;i++){if(f.core.tasks(version.id)[0]?.status==='READY')break;await new Promise(r=>setTimeout(r,10));}
    const task=f.core.tasks(version.id)[0]!;const attempt=host.attempts.create(task.id,'builder','native-attempt');host.attempts.start(attempt.id,'model','native-session','native-start');
    const request:ModelRequest={request_id:randomUUID(),project_id:f.project.id,plan_version_id:version.id,task_id:task.id,attempt_id:attempt.id,role_id:'builder',messages:[{role:'user',content:'hello'}],response_format:'text',max_output_tokens:100,estimated_input_tokens:200,timeout:1000};
    const result=await host.modelGateway.invoke(request);host.worker.stop();return {started,request,result};
  }
  return {...f,s,n,host,patch,schema,declaration,prepared,assessment,configure,prepare,health,assess,contract,shadow,launchAndInvoke};
}

