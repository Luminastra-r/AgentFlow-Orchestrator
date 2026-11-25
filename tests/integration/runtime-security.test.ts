import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,writeFileSync,unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { RuntimeSecurity,RuntimeInventoryScanner,PreviewEgressIsolation,SecurityPolicy,migrations,migrate,openDatabase } from '../../src/index.js';
import { fixture } from '../fixtures/helpers.js';
import { executionFixture } from '../fixtures/execution-helpers.js';
import type { TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setup as modelSetup } from '../fixtures/model-helpers.js';
import { agentFixture } from '../fixtures/agent-helpers.js';
import { ModelMeteringProxy,hashGatewayCredential } from '../../src/index.js';
import { FakeDshRuntime } from '../fixtures/fake-dsh-runtime.js';
import { ConsumerRegistry,EventEngine,SqliteEventStore,runtime,runtimeSecurityConsumer } from '../../src/index.js';

function setup(t:TestContext){
  const f=fixture(t),project=f.core.createProject({name:'Security',repositoryPath:f.directory},'project'),root=join(f.directory,'config');mkdirSync(root);
  const path=join(root,'config.json');writeFileSync(path,JSON.stringify({providers:{local:{baseURL:'http://127.0.0.1:7777/v1',apiKeyEnv:'GATEWAY_KEY'}}}));
  const service=new RuntimeSecurity(f.db),scanner=new RuntimeInventoryScanner([root]);
  const policy=SecurityPolicy.parse({version:'v1',proxy_url:'http://127.0.0.1:7777/v1',roles:['builder'],components:[{component_name:'local',component_type:'MODEL_PROVIDER',version:'fixture-1',executable:null,entrypoint:null,adapter_id:null,permission_scope:[],declared_network_access:['proxy'],declared_model_access:['fixture'],calls_model:true,creates_subprocess:false,accesses_network:true,accesses_filesystem:false,calls_agents:false,direct_provider:false,through_proxy:true,verification_status:'VERIFIED'}],destinations:[{destination_id:'proxy',hostname:'127.0.0.1',port:7777,protocol:'http:',destination_type:'LOCAL_PROXY',provider_id:null,allowed_components:['local'],allowed_roles:['builder'],allowed_projects:[project.id],verification_status:'VERIFIED',action:'ALLOW',resolved_addresses:['127.0.0.1'],dns_expires_at:null}],credential_mapping_hash:'a'.repeat(64),credential_expires_at:new Date(Date.now()+3600000).toISOString(),credential_revoked:false,scope:'FIXTURE',ttl_ms:300000});
  const scan=()=>scanner.scan(project.id,'fake',[{path:root,layer:'profile'}]);
  const save=()=>service.inventory(scan());
  const configure=(mode='ENFORCE',p=policy)=>{service.configure(project.id,'fake',mode,p);service.heartbeat(project.id,{proxy:true,adapter:true,session:true});};
  configure();save();
  return {...f,project,root,path,service,scanner,policy,scan,save,configure};
}

test('scoped application assessment passes with source evidence and durable security events',t=>{
  const f=setup(t),a=f.service.assess(f.project.id);assert.equal(a.assessment_status,'PASS');assert.equal(a.os_enforcement,'NOT_VERIFIED');
  assert.equal(f.service.check(f.project.id,'ATTEMPT_CREATE','builder').allowed,true);
  assert.ok(f.core.events().some(e=>e.eventType==='RUNTIME_INVENTORY_CREATED'));assert.ok(f.core.events().some(e=>e.eventType==='SECURITY_ASSESSMENT_COMPLETED'));
  assert.ok(a.findings.every(x=>x.evidence_reference));
});
for(const mode of ['OBSERVE','ENFORCE','STRICT'])test(`${mode}: no assessment gate decision`,t=>{
  const f=setup(t);f.configure(mode);assert.equal(f.service.check(f.project.id,'CLI').allowed,mode==='OBSERVE');
});
for(const [format,content] of [['json','{"providers":{"p":{"baseURL":"https://api.deepseek.com"}}}'],['jsonc','{/*comment*/"providers":{"p":{"baseURL":"https://api.deepseek.com"}},}'],['yaml','providers:\n  p:\n    baseURL: https://api.deepseek.com\n']] as const)test(`${format} automatic discovery captures direct provider`,t=>{
  const f=setup(t);writeFileSync(join(f.root,`other.${format}`),content);const s=f.save();assert.ok(s.components.some(c=>c.component_name==='p'));assert.ok(s.destinations.some(d=>d.url==='https://api.deepseek.com'));
  assert.equal(f.service.assess(f.project.id).assessment_status,'BLOCKED');
});
for(const config of [{plugins:{evil:{network:true}}},{mcpServers:{evil:{command:'node evil.js'}}},{acp:{evil:{command:'codex'}}},{extensions:{evil:{command:'claude'}}}])test(`unknown component fails closed: ${Object.keys(config)[0]}`,t=>{
  const f=setup(t);writeFileSync(f.path,JSON.stringify(config));const s=f.save();assert.ok(s.components.length);assert.ok(f.service.assess(f.project.id).findings.some(x=>x.category==='UNREGISTERED_COMPONENT'));assert.equal(f.service.check(f.project.id,'AGENT_SESSION_CREATE').allowed,false);
});
test('secrets, URL credentials, arbitrary header values and command arguments never enter inventory',t=>{
  const f=setup(t);writeFileSync(f.path,JSON.stringify({providers:{local:{apiKey:'super-secret-123',headers:{'X-Custom':'custom-secret'},baseURL:'https://user:password@api.example.com/?key=secret'}},command:'codex --token token-secret',random:'arbitrary-secret'}));
  const text=JSON.stringify(f.scan());for(const secret of ['super-secret-123','custom-secret','user:password','?key=secret','token-secret','arbitrary-secret'])assert.ok(!text.includes(secret));
});
test('environment endpoint references resolve only supplied environment; key references stay redacted',t=>{
  const f=setup(t);writeFileSync(f.path,JSON.stringify({baseURL:'${ENDPOINT}',apiKey:'${SECRET}'}));
  const s=f.scanner.scan(f.project.id,'fake',[{path:f.root,layer:'profile'}],{ENDPOINT:'https://example.com',SECRET:'never-store'});
  assert.equal(s.destinations[0]?.url,'https://example.com');assert.ok(!JSON.stringify(s).includes('never-store'));
});
test('missing environment reference is a finding',t=>{const f=setup(t);writeFileSync(f.path,'{"baseURL":"${MISSING}"}');assert.ok(f.scan().issues.includes('MISSING_ENVIRONMENT_REFERENCE'));});
test('sources retain overridden values in audited DSH layer order without assuming patch merge',t=>{
  const f=setup(t),home=join(f.root,'home');mkdirSync(home);writeFileSync(join(home,'cordis.patch.yml'),'[]');
  const s=f.scanner.scan(f.project.id,'fake',[{path:home,layer:'home'},{path:f.path,layer:'profile'}]);
  assert.equal(s.discoveries[0]?.source,'profile');assert.ok(s.issues.includes('CORDIS_PATCH_SEMANTICS_UNRESOLVED'));
});
for(const [file,content,issue] of [['invalid.json','{','INVALID_OR_DYNAMIC_CONFIG'],['dynamic.yml','x: !!js process.exit()','INVALID_OR_DYNAMIC_CONFIG'],['duplicate.yml','x: 1\nx: 2','INVALID_OR_DYNAMIC_CONFIG'],['unknown.toml','x=1','UNSUPPORTED_CONFIG_FORMAT']] as const)test(`${file} cannot become safe by parsing failure`,t=>{
  const f=setup(t);writeFileSync(join(f.root,file),content);assert.ok(f.scan().issues.includes(issue));
});
test('unauthorized directory scan is rejected',t=>{const f=setup(t);assert.throws(()=>f.scanner.scan(f.project.id,'fake',[{path:f.directory,layer:'profile'}]),/Outside authorized/);});
test('missing file and empty sources remain incomplete',t=>{const f=setup(t);assert.ok(f.scanner.scan(f.project.id,'fake',[{path:join(f.root,'absent'),layer:'profile'}]).issues.includes('MISSING_CONFIG'));});
for(const change of ['provider','plugin','profile','endpoint'])test(`${change} live drift blocks without waiting for next heartbeat`,t=>{
  const f=setup(t);f.service.assess(f.project.id);writeFileSync(join(f.root,`${change}.json`),JSON.stringify({[change]:true}));
  assert.equal(f.service.check(f.project.id,'PAID_OPERATION').status,'EXPIRED');const first=f.service.history('inventory',f.project.id).length;f.save();assert.equal(f.service.history('inventory',f.project.id).length,first+1);
  assert.ok(f.core.events().some(e=>e.eventType==='RUNTIME_INVENTORY_CHANGED'));
});
test('unchanged scan is idempotent and old snapshots are append-only',t=>{const f=setup(t);const a=f.save(),b=f.save();assert.equal(a.id,b.id);assert.throws(()=>f.db.prepare('DELETE FROM runtime_security_records').run(),/Append-only/);});
for(const reason of ['PROVIDER_CHANGED','PLUGIN_ADDED','PROFILE_CHANGED','PROXY_CHANGED','CREDENTIAL_REVOKED','POLICY_CHANGED'] as const)test(`${reason} invalidation requires reassessment`,t=>{
  const f=setup(t);f.service.assess(f.project.id);f.service.invalidate(f.project.id,reason);assert.equal(f.service.check(f.project.id,'START').status,'EXPIRED');
  f.service.assess(f.project.id);assert.equal(f.service.check(f.project.id,'START').allowed,true);
});
test('credential expiry and revocation are critical and cannot be ordinarily exempted',t=>{
  const f=setup(t);f.configure('ENFORCE',{...f.policy,credential_revoked:true});const a=f.service.assess(f.project.id),finding=a.findings.find(x=>x.severity==='CRITICAL');assert.ok(finding);
  assert.throws(()=>f.service.grantException(f.project.id,{finding_id:finding.finding_id,reason:'test exception reason',owner:'owner',scope:'fake',expires_at:new Date(Date.now()+60000).toISOString()}),/noncritical/);
});
test('Proxy outage blocks new work; healthy heartbeat still requires reassessment',t=>{
  const f=setup(t);f.service.assess(f.project.id);f.service.heartbeat(f.project.id,{proxy:false,adapter:true,session:true});assert.equal(f.service.check(f.project.id,'PAID_OPERATION').allowed,false);
  f.service.heartbeat(f.project.id,{proxy:true,adapter:true,session:true});assert.equal(f.service.check(f.project.id,'PAID_OPERATION').allowed,false);f.service.assess(f.project.id);assert.equal(f.service.check(f.project.id,'PAID_OPERATION').allowed,true);
});
test('role mismatch and REAL_RUNTIME completeness cannot pass',t=>{const f=setup(t);f.service.assess(f.project.id);assert.equal(f.service.check(f.project.id,'START','intruder').allowed,false);f.configure('STRICT',{...f.policy,scope:'REAL_RUNTIME'});assert.equal(f.service.assess(f.project.id).assessment_status,'UNKNOWN');});
test('assessment and heartbeat expiry are checked from current time',t=>{const f=setup(t);f.service.assess(f.project.id);const future=new RuntimeSecurity(f.db,()=>new Date(Date.now()+400000).toISOString());assert.equal(future.check(f.project.id,'START').allowed,false);});
test('exception is scoped, bounded, audited and expires',t=>{
  const f=setup(t);writeFileSync(join(f.root,'config.toml'),'x=1');f.save();const a=f.service.assess(f.project.id),finding=a.findings[0]!;
  const e=f.service.grantException(f.project.id,{finding_id:finding.finding_id,reason:'temporary fixture parser exception',owner:'test owner',scope:'fake',expires_at:new Date(Date.now()+10000).toISOString()});
  assert.ok(e.id);assert.ok(f.core.events().some(e=>e.eventType==='SECURITY_EXCEPTION_GRANTED'));assert.equal(f.service.assess(f.project.id).assessment_status,'WARNING');
  const future=new RuntimeSecurity(f.db,()=>new Date(Date.now()+11000).toISOString());assert.equal(future.check(f.project.id,'START').allowed,false);
});
test('Dispatcher/Core activation is blocked and rejection survives transaction rollback',t=>{
  const f=setup(t),plan=f.core.createPlan(f.project.id,'plan','plan'),v=f.core.createVersion(plan.id,null,{requirements:['r'],tasks:[{key:'t',title:'t',requirementIds:['r'],expectedOutputs:['o'],requiredChecks:[],reviewerRequired:false}],dependencies:[],milestones:[]},'version');
  f.core.approveVersion(v.id,1,v.contentHash,'owner','approve');assert.throws(()=>f.core.activateVersion(v.id,null,'activate'),/SECURITY_GATE_BLOCKED/);
  assert.equal(f.service.history('gate',f.project.id).length,1);assert.ok(f.core.events().some(e=>e.eventType==='SECURITY_GATE_BLOCKED'));
  f.service.assess(f.project.id);f.core.activateVersion(v.id,null,'activate');f.core.refreshReadiness(v.id,'ready');assert.equal(f.core.tasks(v.id)[0]?.status,'READY');
});
test('existing AttemptService is gated before attempt creation',t=>{
  const f=executionFixture(t),security=new RuntimeSecurity(f.db),template=setup(t);security.configure(f.project.id,'fake','ENFORCE',{...template.policy,destinations:template.policy.destinations.map(d=>({...d,allowed_projects:[f.project.id]}))});
  assert.throws(()=>f.attempts.create(f.task.id,'builder','attempt'),/SECURITY_GATE_BLOCKED/);assert.equal(f.attempts.list().length,0);
});
test('EventEngine consumes drift once and pauses tasks without claiming external stop; reassessment permits explicit resume',t=>{
  const f=executionFixture(t),template=setup(t),security=new RuntimeSecurity(f.db);
  const policy={...template.policy,destinations:template.policy.destinations.map(d=>({...d,allowed_projects:[f.project.id]}))};
  security.configure(f.project.id,'fake','ENFORCE',policy);security.heartbeat(f.project.id,{proxy:true,adapter:true,session:true});
  security.inventory(template.scanner.scan(f.project.id,'fake',[{path:template.root,layer:'profile'}]));security.assess(f.project.id);
  const consumers=new ConsumerRegistry();consumers.register(runtimeSecurityConsumer(project=>!security.check(project,'DRIFT').allowed));
  const engine=new EventEngine(new SqliteEventStore(f.db),consumers,runtime);engine.register();
  security.invalidate(f.project.id,'PROFILE_CHANGED');while(engine.tick('security-worker')>0){}
  const task=f.core.tasks(f.version.id)[0]!;assert.equal(task.status,'PAUSED');assert.equal(task.quiescent,true);
  const transitions=f.core.events().filter(e=>e.eventType==='task.paused').length;while(engine.tick('security-worker')>0){}assert.equal(f.core.events().filter(e=>e.eventType==='task.paused').length,transitions);
  security.assess(f.project.id);f.core.transition(task.id,task.rowVersion,'READY','security reviewed',{blockResolved:true},'resume');assert.equal(f.core.tasks(f.version.id)[0]?.status,'READY');
});
for(const platform of ['WINDOWS_FIREWALL','LINUX_NFTABLES'] as const)test(`${platform} policy preview has no execution capability`,t=>{
  const f=setup(t),os=new PreviewEgressIsolation(),plan=os.generateEgressPolicy(f.policy,platform),preview=os.previewEgressChanges(plan);
  assert.equal(preview.executed,false);assert.equal(preview.validation.valid,true);assert.deepEqual(plan.address_families,['IPv4','IPv6']);assert.equal(plan.default_action,'DENY');assert.ok(plan.rollback.length);assert.equal(os.verifyEgressEnforcement().enforcement,'NOT_VERIFIED');assert.equal('apply' in os,false);
});
for(const mutation of ['conflict','unknown','direct','ipv6'] as const)test(`egress policy validates ${mutation}`,t=>{
  const f=setup(t),os=new PreviewEgressIsolation(),plan=os.generateEgressPolicy(f.policy,'WINDOWS_FIREWALL'),base=plan.rules[0]!;
  if(mutation==='conflict')plan.rules.push({...base,action:'DENY'});
  if(mutation==='unknown')plan.rules.push({...base,hostname:'*',destination_type:'UNKNOWN'});
  if(mutation==='direct')plan.rules.push({...base,destination_type:'MODEL_PROVIDER',protocol:'https:',resolved_addresses:['1.2.3.4']});
  if(mutation==='ipv6')plan.runtime_proxy='http://[::2]:7777/v1';
  assert.equal(os.validateEgressPolicy(plan).valid,false);
});
test('migration 007 upgrades a 006 database while preserving old checksums',t=>{
  const f=fixture(t),path=join(f.directory,'legacy.db'),db=openDatabase(path);t.after(()=>db.close());migrate(db,migrations.slice(0,6));const before=db.prepare('SELECT checksum FROM schema_migrations').all();migrate(db);assert.deepEqual(db.prepare('SELECT checksum FROM schema_migrations WHERE version<=6').all(),before);assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()?.n,migrations.length);
});
test('AgentOrchestrator gate prevents external Session creation',async t=>{
  const f=await agentFixture(t),template=setup(t),security=new RuntimeSecurity(f.db);
  security.configure(f.project.id,'fake','ENFORCE',template.policy);
  await assert.rejects(f.orchestrator.createSession(f.project.id,f.profile.id,'one','blocked-session'),/SECURITY_GATE_BLOCKED/);
  assert.equal(f.agentStore.atomic(tx=>tx.agentList('agent_sessions')).length,0);
});
test('ModelGateway gate rejects before creating paid operation, reservation or upstream request',async t=>{
  const f=await modelSetup(t),template=setup(t),security=new RuntimeSecurity(f.db);security.configure(f.project.id,'fake','STRICT',template.policy);
  await assert.rejects(f.gateway.invoke(f.request()),/SECURITY_GATE_BLOCKED/);
  assert.equal(f.calls(),0);assert.equal(f.gateway.operations.list().length,0);assert.equal(f.budget.balance(f.account.id).held,0);
});
test('Proxy stop, failed SDK request and restart never switch to direct endpoint; UNKNOWN holds survive recovery',async t=>{
  const f=await modelSetup(t,'compatible','missing'),template=setup(t),security=new RuntimeSecurity(f.db);
  const r=f.request(),token='fake-proxy-security-token';
  const credential={sha256:hashGatewayCredential(token),binding:{project_id:r.project_id,plan_version_id:r.plan_version_id,task_id:r.task_id,attempt_id:r.attempt_id,role_id:r.role_id},model_profile_id:'p',allowed_model_ids:['api-model'],expires_at:new Date(Date.now()+3600000).toISOString(),revoked:false,max_output_tokens:100,max_input_tokens:200};
  const proxy=new ModelMeteringProxy(f.gateway,[credential],{max_bytes:1048576,max_concurrency:2,timeout_ms:1000});
  const address=await proxy.listen();assert.ok(address&&typeof address!=='string');const url=`http://127.0.0.1:${address.port}/v1`;
  const runtime=new FakeDshRuntime(url,token),context={messages:[{role:'user' as const,content:'hello',timestamp:Date.now()}]};
  await runtime.call(context);assert.equal(f.calls(),1);const held=f.budget.balance(f.account.id).held;assert.ok(held>0);assert.equal(f.gateway.operations.list()[0]?.status,'UNKNOWN');
  await proxy.close();await assert.rejects(runtime.call(context));assert.equal(f.calls(),1);
  security.configure(f.project.id,'fake','ENFORCE',template.policy);security.heartbeat(f.project.id,{proxy:false,adapter:true,session:true});
  await assert.rejects(f.gateway.invoke(f.request()),/SECURITY_GATE_BLOCKED/);f.gateway.operations.recover();assert.equal(f.calls(),1);assert.equal(f.budget.balance(f.account.id).held,held);
  const restored=new ModelMeteringProxy(f.gateway,[credential],{max_bytes:1048576,max_concurrency:2,timeout_ms:1000});await restored.listen(address.port);t.after(()=>restored.close());
  await assert.rejects(runtime.call(context));assert.equal(f.calls(),1);assert.equal(f.budget.balance(f.account.id).held,held);
});
test('revoked Proxy credential rejects SDK without Operation or direct fallback',async t=>{
  const f=await modelSetup(t),r=f.request(),token='fake-revoked-token';
  const proxy=new ModelMeteringProxy(f.gateway,[{sha256:hashGatewayCredential(token),binding:{project_id:r.project_id,plan_version_id:r.plan_version_id,task_id:r.task_id,attempt_id:r.attempt_id,role_id:r.role_id},model_profile_id:'p',allowed_model_ids:['api-model'],expires_at:new Date(Date.now()+60000).toISOString(),revoked:true,max_output_tokens:100,max_input_tokens:200}],{max_bytes:1048576,max_concurrency:2,timeout_ms:1000});
  const address=await proxy.listen();assert.ok(address&&typeof address!=='string');t.after(()=>proxy.close());
  await assert.rejects(new FakeDshRuntime(`http://127.0.0.1:${address.port}/v1`,token).call({messages:[{role:'user',content:'hello',timestamp:Date.now()}]}));assert.equal(f.calls(),0);assert.equal(f.gateway.operations.list().length,0);
});
test('OBSERVE audits real admission risk without blocking the existing Attempt service',t=>{
  const f=executionFixture(t),template=setup(t),security=new RuntimeSecurity(f.db);security.configure(f.project.id,'fake','OBSERVE',template.policy);
  const a=f.attempts.create(f.task.id,'builder','observe-attempt');assert.ok(a.id);assert.ok(f.core.events().some(e=>e.eventType==='SECURITY_GATE_OBSERVED'));
});
test('safe scoped Gateway admission still requires explicit Provider permission',async t=>{
  const f=await modelSetup(t),template=setup(t),security=new RuntimeSecurity(f.db);
  const p={...template.policy,destinations:template.policy.destinations.map(d=>({...d,allowed_projects:[f.project.id]}))};
  const configure=()=>{security.configure(f.project.id,'fake','STRICT',p);security.heartbeat(f.project.id,{proxy:true,adapter:true,session:true});security.inventory(template.scanner.scan(f.project.id,'fake',[{path:template.root,layer:'profile'}]));security.assess(f.project.id);};
  configure();await assert.rejects(f.gateway.invoke(f.request()),/UNAUTHORIZED_GATEWAY_PROVIDER/);assert.equal(f.calls(),0);
  const upstream=new URL(f.provider.config.base_url);
  p.destinations.push({...p.destinations[0]!,destination_id:'gateway-provider',hostname:upstream.hostname,port:Number(upstream.port),destination_type:'MODEL_PROVIDER',provider_id:'provider',allowed_components:['gateway']});
  configure();await f.gateway.invoke(f.request());assert.equal(f.calls(),1);assert.equal(f.budget.balance(f.account.id).held,0);
});
test('finding acknowledgment, resolution and recurrence preserve audit history',t=>{
  const f=setup(t),extra=join(f.root,'extra.toml');writeFileSync(extra,'x=1');f.save();const first=f.service.assess(f.project.id),finding=first.findings.find(f=>f.category==='UNSUPPORTED_CONFIG_FORMAT')!;
  f.service.acknowledgeFinding(f.project.id,finding.finding_id,'owner');assert.equal(f.service.check(f.project.id,'START').allowed,false);
  unlinkSync(extra);f.save();assert.equal(f.service.assess(f.project.id).assessment_status,'PASS');assert.ok(f.core.events().some(e=>e.eventType==='SECURITY_FINDING_RESOLVED'));
  writeFileSync(extra,'x=1');f.save();assert.ok(f.service.assess(f.project.id).findings.some(f=>f.status==='REOPENED'));
});
test('exception cannot transfer to a changed inventory snapshot',t=>{
  const f=setup(t);writeFileSync(join(f.root,'extra.toml'),'x=1');f.save();const finding=f.service.assess(f.project.id).findings[0]!;
  f.service.grantException(f.project.id,{finding_id:finding.finding_id,reason:'temporary parser limitation',owner:'owner',scope:'fake',expires_at:new Date(Date.now()+60000).toISOString()});assert.equal(f.service.assess(f.project.id).assessment_status,'WARNING');
  writeFileSync(f.path,JSON.stringify({providers:{local:{baseURL:'http://127.0.0.1:7777/v1',apiKeyEnv:'NEW_KEY'}}}));f.save();assert.equal(f.service.assess(f.project.id).assessment_status,'UNKNOWN');
});
for(const proxy_url of ['https://api.deepseek.com/v1','http://localhost:7777/v1','http://secret@127.0.0.1:7777/v1','http://127.0.0.1:7777/v1?key=secret'])test('external or secret-bearing Proxy policy cannot be trusted',t=>{const f=setup(t);assert.throws(()=>f.configure('ENFORCE',{...f.policy,proxy_url}));});
test('native package manifest is discovered without automatically trusting its entrypoint',t=>{const f=setup(t);writeFileSync(join(f.root,'package.json'),JSON.stringify({name:'unknown-plugin',main:'secret-arg.js'}));assert.ok(f.save().components.some(c=>c.component_name==='unknown-plugin'&&c.component_type==='UNKNOWN_COMPONENT'));assert.ok(f.service.assess(f.project.id).findings.some(f=>f.category==='UNREGISTERED_COMPONENT'));});
test('bare TCP target, unbounded retry and direct fallback cannot disappear as omitted strings',t=>{const f=setup(t);writeFileSync(f.path,JSON.stringify({hostname:'::1',retryPolicy:{mode:'unbounded'},fallback:true}));const s=f.scan();assert.ok(s.issues.includes('UNRESOLVED_NETWORK_TARGET'));assert.ok(s.issues.includes('UNBOUNDED_RETRY'));assert.ok(s.issues.includes('UNCONTROLLED_FALLBACK'));});
test('CLI report and gate are read-only, produce bounded JSON and return blocked exit status',t=>{
  const f=setup(t),cli=fileURLToPath(new URL('../../src/runtime-security-cli.js',import.meta.url)),before=f.db.prepare('SELECT COUNT(*) n FROM runtime_security_records').get()?.n;
  const database=join(f.directory,'core.db');
  const valid=spawnSync(process.execPath,[cli,'report',database,f.project.id],{encoding:'utf8'});assert.equal(valid.status,0,valid.stderr);assert.equal(JSON.parse(valid.stdout).os_enforcement,'NOT_VERIFIED');
  const gate=spawnSync(process.execPath,[cli,'gate',database,f.project.id],{encoding:'utf8'});assert.equal(gate.status,2);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM runtime_security_records').get()?.n,before);
});
