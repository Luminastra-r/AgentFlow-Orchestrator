import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from '../fixtures/model-helpers.js';
import { secureRuntime,nativeRuntime } from '../fixtures/runtime-hardening-helpers.js';

const cli=fileURLToPath(new URL('../../src/runtime-security-cli.js',import.meta.url));
test('CLI host preview rebuilds actual graph without source writes, health probes or provider requests',async t=>{
  const f=await setup(t),s=secureRuntime(f),descriptor=join(f.directory,'host-cli.json');
  writeFileSync(descriptor,JSON.stringify({authorized_roots:[f.directory],runtime_profile_id:'fake',profiles:f.gateway.registry.profiles,routes:f.gateway.registry.routes,providers:[f.provider.config]}));
  const before=f.db.prepare('SELECT COUNT(*) n FROM events').get()?.n,bytes=readFileSync(descriptor);
  for(const command of ['host-verify','host-preflight','plugin-permissions']){
    const child=spawnSync(process.execPath,[cli,command,f.path,f.project.id,descriptor,'--dry-run'],{encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);const output=JSON.parse(child.stdout);
    assert.equal(output.persistent_effects,false);assert.equal(output.result.assembly.verification_status,'VERIFIED');
    assert.equal(output.result.readiness,'UNKNOWN');assert.equal(output.result.would_start,false);assert.equal(output.result.model_calls,0);
  }
  assert.equal(f.calls(),0);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM events').get()?.n,before);assert.deepEqual(readFileSync(descriptor),bytes);await s.host.shutdown();
});

test('CLI persisted host reports never claim a current live host',async t=>{
  const f=await setup(t),s=secureRuntime(f);
  const child=spawnSync(process.execPath,[cli,'host-report',f.path,f.project.id],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);const output=JSON.parse(child.stdout);
  assert.equal(output.live_host_verified,false);assert.equal(output.scope,'PERSISTED_REPORT_ONLY');assert.ok(output.completeness.id);await s.host.shutdown();
});

test('CLI package and plugin inspections use authorized files without executing plugin code',async t=>{
  const f=await setup(t),n=nativeRuntime(f.directory),file=join(f.directory,'inspect.json');
  writeFileSync(join(n.plugin,'index.js'),'throw Error("must never execute")');
  writeFileSync(file,JSON.stringify({authorized_roots:[f.directory],specifier:'fake-plugin',anchors:[n.input.install_anchor],mode:'import'}));
  const pkg=spawnSync(process.execPath,[cli,'package-inspect',f.path,f.project.id,file,'--dry-run'],{encoding:'utf8'});
  assert.equal(pkg.status,0,pkg.stderr);assert.equal(JSON.parse(pkg.stdout).result.status,'VERIFIED');
  writeFileSync(file,JSON.stringify({authorized_roots:[f.directory],configuration:n.input}));
  const plugin=spawnSync(process.execPath,[cli,'plugin-inspect',f.path,f.project.id,file,'--dry-run'],{encoding:'utf8'});
  assert.equal(plugin.status,0,plugin.stderr);assert.equal(JSON.parse(plugin.stdout).result.plugins[0].component_name,'fake-plugin');assert.equal(f.calls(),0);
});

test('CLI unattended preview and standalone launch cannot trust a serialized live proof',async t=>{
  const f=await setup(t),s=secureRuntime(f),file=join(f.directory,'contract-cli.json');
  writeFileSync(file,JSON.stringify(s.contract()));
  const preview=spawnSync(process.execPath,[cli,'unattended-preflight',f.path,f.project.id,file,'--dry-run'],{encoding:'utf8'});
  assert.equal(preview.status,0,preview.stderr);assert.equal(JSON.parse(preview.stdout).result.would_start,false);
  const actual=spawnSync(process.execPath,[cli,'unattended-preflight',f.path,f.project.id,file],{encoding:'utf8'});assert.equal(actual.status,1);
  writeFileSync(file,JSON.stringify({contract:s.contract(),version_id:f.version.id,previous_version_id:null,key:'cli-launch'}));
  const launch=spawnSync(process.execPath,[cli,'unattended-launch',f.path,f.project.id,file],{encoding:'utf8'});assert.equal(launch.status,1);assert.equal(f.calls(),0);await s.host.shutdown();
});
