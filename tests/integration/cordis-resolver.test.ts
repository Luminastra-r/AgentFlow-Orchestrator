import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync,unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { applyCordisPatches,CordisConfigurationResolver,type CordisEntry } from '../../src/index.js';
import { applyEntryPatches } from '../fixtures/vendor/cordis-patch-pinned.js';
import { fixture } from '../fixtures/helpers.js';
import { nativeRuntime } from '../fixtures/runtime-hardening-helpers.js';

const cases:{name:string;base:CordisEntry[];patches:CordisEntry[]}[]=[
 {name:'single entry override',base:[{id:'a',config:1}],patches:[{id:'a',config:2}]},
 {name:'nested objects replace whole config',base:[{id:'a',config:{a:1,nested:{old:true}}}],patches:[{id:'a',config:{nested:{new:true}}}]},
 {name:'array replacement',base:[{id:'a',config:[1,2]}],patches:[{id:'a',config:[3]}]},
 {name:'empty array clears config',base:[{id:'a',config:[1]}],patches:[{id:'a',config:[]}]},
 {name:'empty object clears fields',base:[{id:'a',config:{x:1}}],patches:[{id:'a',config:{}}]},
 {name:'null is assigned verbatim',base:[{id:'a',config:{x:1}}],patches:[{id:'a',config:null,disabled:null}]},
 {name:'root insert appends',base:[{id:'a'}],patches:[{insert:[{id:'b'}]}]},
 {name:'group insert appends',base:[{id:'g',group:true,config:[{id:'a'}]}],patches:[{id:'g',insert:[{id:'b'}]}]},
 {name:'group nonarray config becomes array',base:[{id:'g',group:true,config:null}],patches:[{id:'g',insert:[{id:'b'}]}]},
 {name:'later patch targets newly inserted entry',base:[],patches:[{insert:[{id:'a',config:1}]},{id:'a',config:2}]},
 {name:'nested group index',base:[{id:'g',group:true,config:[{id:'a',config:1}]}],patches:[{id:'a',config:2}]},
 {name:'name mismatch skips patch',base:[{id:'a',name:'one',config:1}],patches:[{id:'a',name:'two',config:2}]},
 {name:'missing ID warning',base:[],patches:[{config:2}]},
 {name:'missing target warning',base:[],patches:[{id:'missing',config:2}]},
 {name:'insert nongroup warning',base:[{id:'a'}],patches:[{id:'a',insert:[]}]},
 {name:'duplicate ID map uses last entry',base:[{id:'a',config:1},{id:'a',config:2}],patches:[{id:'a',config:3}]},
 {name:'disable is not deletion',base:[{id:'a'}],patches:[{id:'a',disabled:true}]},
 {name:'no invented delete operator',base:[{id:'a',config:{keep:1}}],patches:[{id:'a',delete:'config'}]},
 {name:'later layers win',base:[{id:'a'}],patches:[{id:'a',config:1},{id:'a',config:2}]},
 {name:'group config replacement retains upstream map behavior',base:[{id:'g',group:true,config:[{id:'a',config:1}]}],patches:[{id:'g',config:[]},{id:'a',config:2}]},
];
for(const c of cases)test(`pinned Cordis golden: ${c.name}`,()=>{const base=structuredClone(c.base),patches=structuredClone(c.patches);const warnings:string[]=[];const actual=applyCordisPatches(base,patches,r=>warnings.push(r)),nativeWarnings:unknown[]=[];const expected=applyEntryPatches(structuredClone(c.base),structuredClone(c.patches),(...args)=>nativeWarnings.push(args));assert.deepEqual(actual,expected);assert.equal(warnings.length,nativeWarnings.length);assert.deepEqual(base,c.base);});
test('bundle → profile → home → argv produces final config with no deep merge and traces',t=>{
  const f=fixture(t),n=nativeRuntime(f.directory),overlay=join(f.directory,'argv.yml');writeFileSync(join(n.profile,'cordis.patch.yml'),'- id: llm\n  config: {profile: true}');writeFileSync(join(n.home,'cordis.patch.yml'),'- id: llm\n  config: {home: true}');writeFileSync(overlay,'- id: llm\n  config: {argv: true}');
  const r=new CordisConfigurationResolver([f.directory]).resolve({...n.input,overlays:[overlay]});assert.deepEqual(r.effective_config[0]?.config,{argv:true});assert.equal(r.completeness_status,'COMPLETE_FOR_PINNED_VERSION');assert.equal(r.plugins[0]?.verification_status,'FILES_OBSERVED');assert.ok(r.merge_trace.findLast(t=>t.field_path==='llm.config')!.overridden_sources.length>=2);
});
test('environment trust order and allowed-name filtering use data-only exact expressions',t=>{
  const f=fixture(t),n=nativeRuntime(f.directory),projectEnv=join(f.directory,'.env'),userEnv=join(n.home,'.env');writeFileSync(projectEnv,'VALUE=project\n');writeFileSync(userEnv,'VALUE=home\n');writeFileSync(join(n.profile,'cordis.patch.yml'),'- id: llm\n  config:\n    value: !!js process.env.VALUE\n    token: !!js process.env.SECRET\n');
  const input={...n.input,allowed_environment:['VALUE','SECRET'],inherited_environment:{VALUE:'inherited',SECRET:'must-never-persist'},project_env:projectEnv,user_env:userEnv};const r=new CordisConfigurationResolver([f.directory]).resolve(input);assert.deepEqual(r.effective_config[0]?.config,{value:'inherited',token:'[REDACTED]'});assert.ok(!JSON.stringify(r).includes('must-never-persist'));
});
for(const expression of ['process.exit(99)','ctx.get("profileContext")','process.env.UNAUTHORIZED'])test(`dynamic expression remains UNKNOWN: ${expression}`,t=>{const f=fixture(t),n=nativeRuntime(f.directory);writeFileSync(join(n.profile,'cordis.patch.yml'),`- id: llm\n  config: !!js '${expression}'`);const r=new CordisConfigurationResolver([f.directory]).resolve(n.input);assert.equal(r.completeness_status,'PARTIAL');assert.ok(r.unknown_semantics.includes('DYNAMIC_EXPRESSION'));});
for(const broken of ['- 2','{foo: 1}','- id: llm\n  insert: {}','- id: missing\n  config: {}'])test(`invalid or unmatched native patch stays partial: ${broken}`,t=>{const f=fixture(t),n=nativeRuntime(f.directory);writeFileSync(join(n.profile,'cordis.patch.yml'),broken);assert.equal(new CordisConfigurationResolver([f.directory]).resolve(n.input).completeness_status,'PARTIAL');});
for(const kind of ['manifest','entry','version','unauthorized'] as const)test(`plugin evidence rejects ${kind} failure`,t=>{
  const f=fixture(t),n=nativeRuntime(f.directory);if(kind==='manifest')unlinkSync(join(n.plugin,'package.json'));if(kind==='entry')unlinkSync(join(n.plugin,'index.js'));if(kind==='version')writeFileSync(join(n.plugin,'package.json'),'{"name":"fake-plugin","main":"index.js"}');
  const roots=kind==='unauthorized'?[n.profile,n.home]:[f.directory];const r=new CordisConfigurationResolver(roots).resolve(n.input);assert.equal(r.completeness_status,'PARTIAL');assert.ok(r.plugins.length===0||r.plugins.some(p=>p.verification_status==='UNKNOWN'));
});
test('package entry drift changes fingerprint without running plugin code',t=>{const f=fixture(t),n=nativeRuntime(f.directory),resolver=new CordisConfigurationResolver([f.directory]),before=resolver.resolve(n.input);writeFileSync(join(n.plugin,'index.js'),'throw Error("NEVER_EXECUTED")');const after=resolver.resolve(n.input);assert.notEqual(before.fingerprint,after.fingerprint);assert.notEqual(before.plugins[0]?.entrypoint_hash,after.plugins[0]?.entrypoint_hash);});
test('unknown includes, missing bundle and unsafe bootstrap env cannot be COMPLETE',t=>{const f=fixture(t),n=nativeRuntime(f.directory);writeFileSync(join(n.profile,'package.json'),'{"dsh":{"profile":{"bundles":["missing"]}}}');const env=join(f.directory,'.env');writeFileSync(env,'NODE_OPTIONS=bad');const r=new CordisConfigurationResolver([f.directory]).resolve({...n.input,project_env:env,allowed_environment:['NODE_OPTIONS']});assert.ok(r.unknown_semantics.includes('BUNDLE_UNRESOLVED'));assert.ok(r.unknown_semantics.includes('FORBIDDEN_ENVIRONMENT_OVERRIDE'));});
test('bundle identity and exact lock mismatch are recorded as source evidence, never trusted',t=>{const f=fixture(t),n=nativeRuntime(f.directory);writeFileSync(join(n.profile,'package-lock.json'),JSON.stringify({packages:{'node_modules/fake-plugin':{version:'2.0.0'}}}));const r=new CordisConfigurationResolver([f.directory]).resolve(n.input);assert.equal(r.bundles[0]?.bundle_id,'fake-bundle');assert.equal(r.bundles[0]?.version,'1.0.0');assert.ok(r.unknown_semantics.includes('PLUGIN_LOCK_VERSION_MISMATCH'));assert.equal(r.plugins[0]?.verification_status,'UNKNOWN');});
