import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HostAssemblyVerifier,type RuntimeHostGraph } from '../../src/application/runtime-discovery/host-assembly.js';
import { setup as modelSetup } from '../fixtures/model-helpers.js';
import { ConsumerRegistry } from '../../src/application/events/consumer.js';
import { EventEngine } from '../../src/application/events/engine.js';
import { SqliteEventStore } from '../../src/infrastructure/persistence/sqlite/event-store.js';
import { composeRuntimeHost } from '../../src/application/runtime-host.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { AttemptService } from '../../src/application/execution/attempts.js';
import { BudgetService } from '../../src/application/execution/budget.js';

function emptyGraph(mode:RuntimeHostGraph['mode']='MODEL_ONLY'):RuntimeHostGraph{return {hostInstanceId:randomUUID(),projectId:randomUUID(),runtimeProfileId:'fixture',mode,scope:'FAKE_HOST',components:{},recoveryHooks:[],probeBindings:[]};}
test('assembly verifier rejects code-presence or serialized component-list claims',()=>{
  const proof=new HostAssemblyVerifier().verify(emptyGraph());assert.equal(proof.verification_status,'BLOCKED');assert.ok(proof.missing_components.includes('modelGateway'));assert.equal(proof.gateway_coverage_status,'BLOCKED');assert.equal(proof.security_gate_status,'BLOCKED');
});
test('MODEL_ONLY discloses unavailable Agent and Context components without authorizing Agent boundaries',()=>{
  const proof=new HostAssemblyVerifier().verify(emptyGraph());assert.equal(proof.allowed_boundaries,'MODEL_ONLY');assert.ok(proof.optional_missing_components.includes('contextManagement'));assert.ok(!proof.missing_components.includes('contextManagement'));
});
test('AGENT_EXECUTION requires actual Agent registry, ACP and Context assembly',()=>{
  const proof=new HostAssemblyVerifier().verify(emptyGraph('AGENT_EXECUTION'));for(const component of ['agentRegistry','agentOrchestrator','agentAdapter','acpClient','contextManagement'])assert.ok(proof.missing_components.includes(component));assert.equal(proof.verification_status,'BLOCKED');
});
test('verifier detects real Gateway wired to a different Budget instance',async t=>{
  const first=await modelSetup(t),second=await modelSetup(t),graph=emptyGraph();graph.projectId=first.project.id;graph.components={db:first.db,core:first.core,kernel:first.kernel,evidence:first.evidence,budget:second.budget,modelGateway:first.gateway,modelRegistry:first.gateway.registry};
  const proof=new HostAssemblyVerifier().verify(graph);assert.ok(proof.unresolved_dependencies.includes('gateway.budget'));assert.equal(proof.gateway_coverage_status,'BLOCKED');
});
test('swapping a live Gateway dependency changes assembly fingerprint without changing host ID',async t=>{
  const first=await modelSetup(t),second=await modelSetup(t),graph=emptyGraph();graph.projectId=first.project.id;graph.components={db:first.db,core:first.core,kernel:first.kernel,evidence:first.evidence,budget:first.budget,modelGateway:first.gateway,modelRegistry:first.gateway.registry};
  const verifier=new HostAssemblyVerifier(),before=verifier.verify(graph);graph.components.budget=second.budget;const after=verifier.verify(graph);assert.equal(before.host_instance_id,after.host_instance_id);assert.notEqual(before.assembly_fingerprint,after.assembly_fingerprint);
});
test('actual Recovery callback registration changes the proof while a callback list alone does not',async t=>{
  const f=await modelSetup(t),consumers=new ConsumerRegistry(),engine=new EventEngine(new SqliteEventStore(f.db),consumers,f.clock),graph=emptyGraph(),recover=()=>{f.gateway.operations.recover();};graph.components={db:f.db,eventEngine:engine,consumerRegistry:consumers};graph.recoveryHooks=[recover];
  const verifier=new HostAssemblyVerifier();assert.equal(verifier.verify(graph).recovery_registration_status,'BLOCKED');const remove=engine.addRecoveryHook(recover);assert.equal(verifier.verify(graph).recovery_registration_status,'VERIFIED');remove();assert.equal(verifier.verify(graph).recovery_registration_status,'BLOCKED');
});
test('component revocation is represented in both missing-components and graph fingerprint',()=>{
  const graph=emptyGraph(),verifier=new HostAssemblyVerifier(),before=verifier.verify(graph);graph.revokedComponents=['modelGateway'];const after=verifier.verify(graph);assert.ok(after.missing_components.includes('modelGateway'));assert.notEqual(before.assembly_fingerprint,after.assembly_fingerprint);
});
async function composed(t:Parameters<typeof modelSetup>[0]){
  const f=await modelSetup(t);const host=composeRuntimeHost({db:f.db,projectId:f.project.id,runtimeProfileId:'fixture',evidenceRoot:`${f.path}.evidence`,authorizedRoots:[f.directory],modelRegistry:f.gateway.registry,providers:f.gateway.providers,scope:'FAKE_HOST',adopt:{core:f.core,kernel:f.kernel,evidence:f.evidence,attempts:f.attempts,budget:f.budget,executionGate:f.gate,modelGateway:f.gateway}});return {f,host};
}
test('actual Application Composition Root verifies its MODEL_ONLY wiring without model calls',async t=>{
  const {f,host}=await composed(t);try{const proof=host.assembly();assert.equal(proof.verification_status,'VERIFIED',JSON.stringify(proof));assert.equal(proof.scope,'FAKE_HOST');assert.ok(proof.optional_missing_components.includes('contextManagement'));assert.equal(f.calls(),0);}finally{await host.shutdown();}
});
for(const name of ['modelGateway','budget','executionGate','healthMonitor','monitorWorker','contractAuthority','credentialResolver','packageResolver','pluginValidator'] as const)test(`actual root blocks a missing ${name}`,async t=>{
  const {host}=await composed(t);try{delete host.graph.components[name];const proof=host.assembly();assert.equal(proof.verification_status,'BLOCKED');assert.ok(proof.missing_components.includes(name));}finally{await host.shutdown();}
});
test('actual root probe registration cannot be replaced by a named but unbound probe',async t=>{
  const {host}=await composed(t);try{const binding=host.graph.probeBindings[0]!;host.graph.probeBindings=[{probe:{...binding.probe},target:binding.target},...host.graph.probeBindings.slice(1)];const proof=host.assembly();assert.equal(proof.probe_registration_status,'BLOCKED');assert.notEqual(proof.verification_status,'VERIFIED');}finally{await host.shutdown();}
});
test('actual root shutdown/restart creates a new host instance and requires fresh proof',async t=>{
  const {f,host}=await composed(t);const before=host.assembly();await host.shutdown();const restarted=composeRuntimeHost({db:f.db,projectId:f.project.id,runtimeProfileId:'fixture',evidenceRoot:`${f.path}.evidence`,authorizedRoots:[f.directory],modelRegistry:f.gateway.registry,providers:f.gateway.providers,scope:'FAKE_HOST',adopt:{core:f.core,kernel:f.kernel,evidence:f.evidence,attempts:f.attempts,budget:f.budget,executionGate:f.gate,modelGateway:f.gateway}});try{const after=restarted.assembly();assert.equal(after.verification_status,'VERIFIED',JSON.stringify(after));assert.notEqual(before.host_instance_id,after.host_instance_id);assert.notEqual(before.assembly_fingerprint,after.assembly_fingerprint);assert.equal(f.calls(),0);}finally{await restarted.shutdown();}
});
test('actual root detects duplicate Provider registration and revoked component',async t=>{
  const {host}=await composed(t);try{host.revoke('proxy');const proof=host.assembly();assert.equal(proof.verification_status,'BLOCKED');assert.ok(proof.missing_components.includes('proxy'));const providers=host.modelGateway.providers as unknown as object[];providers.push(providers[0]!);const duplicate=host.assembly();assert.ok(duplicate.duplicate_components.some(v=>v.startsWith('provider/')));providers.pop();}finally{await host.shutdown();}
});
test('actual root cannot upgrade missing Agent execution components to VERIFIED',async t=>{
  const {host}=await composed(t);try{host.graph.mode='AGENT_EXECUTION';host.graph.hostInstanceId=runtime.id();const proof=host.assembly();assert.equal(proof.verification_status,'BLOCKED');assert.ok(proof.missing_components.includes('agentAdapter'));assert.ok(proof.missing_components.includes('contextManagement'));}finally{await host.shutdown();}
});
for(const path of ['budget.evidence','attempts.evidence','executionGate.evidence','executionGate.attempts','gateway.operations.evidence','gateway.operations.budget','gateway.operations.kernel'] as const)test(`same-kernel graph still rejects alternate ${path}`,async t=>{
  const {f,host}=await composed(t);const alternateEvidence=new EvidenceService(f.kernel,new LocalEvidenceFiles(`${f.path}.alternate-evidence`));
  let owner:object,key:string,replacement:unknown;
  if(path==='budget.evidence'){owner=f.budget;key='evidence';replacement=alternateEvidence;}
  else if(path==='attempts.evidence'){owner=f.attempts;key='evidence';replacement=alternateEvidence;}
  else if(path==='executionGate.evidence'){owner=f.gate;key='evidence';replacement=alternateEvidence;}
  else if(path==='executionGate.attempts'){owner=f.gate;key='attempts';replacement=new AttemptService(f.kernel,alternateEvidence);}
  else {owner=f.gateway.operations;key=path.split('.').at(-1)!;replacement=key==='evidence'?alternateEvidence:key==='budget'?new BudgetService(f.kernel,alternateEvidence):Object.create(f.kernel);}
  const original=Reflect.get(owner,key);Reflect.set(owner,key,replacement);
  try{const proof=host.assembly();assert.notEqual(proof.verification_status,'VERIFIED');assert.ok(proof.unresolved_dependencies.includes(path),JSON.stringify(proof));}finally{Reflect.set(owner,key,original);await host.shutdown();}
});
test('copied health consumer spec cannot counterfeit trusted monitor registration',async t=>{
  const {host}=await composed(t);const originalRegistry=host.graph.components.consumerRegistry!,originalEngineRegistry=host.components.eventEngine!.registry,originalConsumer=host.graph.healthConsumer;
  const registry=new ConsumerRegistry(),forged={spec:originalConsumer!.spec,handle:()=>({outcome:'NOOP' as const,detail:'counterfeit'})};for(const consumer of originalRegistry.list())registry.register(consumer===originalConsumer?forged:consumer);
  host.graph.components.consumerRegistry=registry;Reflect.set(host.components.eventEngine!,'registry',registry);host.graph.healthConsumer=forged;
  try{assert.equal(host.assembly().probe_registration_status,'BLOCKED');}finally{host.graph.components.consumerRegistry=originalRegistry;Reflect.set(host.components.eventEngine!,'registry',originalEngineRegistry);if(originalConsumer)host.graph.healthConsumer=originalConsumer;else delete host.graph.healthConsumer;await host.shutdown();}
});
