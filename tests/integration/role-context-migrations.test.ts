import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { spawn,spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { migrate,migrations,openDatabase,Core,SqliteUnitOfWork,runtime,defaultRoleContractConfig } from '../../src/index.js';
import { fixture } from '../fixtures/helpers.js';
import { executionFixture } from '../fixtures/execution-helpers.js';

test('Migration009 upgrades008 atomically preserving old rows and every original checksum',t=>{
  const f=fixture(t),db=openDatabase(join(f.directory,'version8.db'));t.after(()=>db.close());migrate(db,migrations.slice(0,8));
  const core=new Core(new SqliteUnitOfWork(db),runtime),project=core.createProject({name:'Existing008',repositoryPath:f.directory},'existing008');
  const oldProject=db.prepare('SELECT data FROM projects WHERE id=?').get(project.id);
  const before=db.prepare('SELECT * FROM schema_migrations').all();
  migrate(db);assert.deepEqual(db.prepare('SELECT * FROM schema_migrations WHERE version<=8').all(),before);
  assert.deepEqual(db.prepare('SELECT data FROM projects WHERE id=?').get(project.id),oldProject);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()?.n,9);
  const after=db.prepare('SELECT * FROM schema_migrations').all();migrate(db);assert.deepEqual(db.prepare('SELECT * FROM schema_migrations').all(),after);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('role_contract_versions','context_source_references','context_package_records','handoff_contracts') ORDER BY name").all().map(r=>r.name),['context_package_records','context_source_references','handoff_contracts','role_contract_versions']);
});

test('Migration009 failure rolls back DDL and ledger before a safe retry',t=>{
  const f=fixture(t),db=openDatabase(join(f.directory,'rollback8.db'));t.after(()=>db.close());migrate(db,migrations.slice(0,8));
  const ninth=migrations[8]!;assert.throws(()=>migrate(db,[...migrations.slice(0,8),{...ninth,sql:ninth.sql+'\nINSERT INTO missing_phase3a1a VALUES(1);'}]),/missing_phase3a1a/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()?.n,8);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='context_package_records'").get(),undefined);
  migrate(db);assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()?.n,9);
  assert.throws(()=>migrate(db,[...migrations.slice(0,8),{...ninth,sql:ninth.sql+'\n-- drift'}]),/modified/);
});

test('Migration009 rejects dangling project references and mismatched context aliases',t=>{
  const f=fixture(t),id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.throws(()=>f.db.prepare('INSERT INTO role_contract_versions(id,data) VALUES(?,?)').run(id,JSON.stringify({id,project_id:id,role_id:'builder',role_version:1,previous_version_id:null})),/FOREIGN KEY/);
  assert.throws(()=>f.db.prepare('INSERT INTO context_source_references(id,data) VALUES(?,?)').run(id,JSON.stringify({context_id:'other',project_id:id})),/CHECK/);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('Role contract commit survives process exit and crash before commit leaves no version or receipt',t=>{
  const f=executionFixture(t),file=join(f.directory,'role-input.json'),worker=fileURLToPath(new URL('../fixtures/role-context-process-worker.js',import.meta.url));
  const config=defaultRoleContractConfig('BUILDER',{project_id:f.project.id,role_id:'builder',permission_scope:{task_ids:[f.task.id],workspace_aliases:[],read_roots:[f.directory],write_roots:[f.directory]},model_routing_policy:{policy:'COST_FIRST',allowed_profile_ids:['configured'],requires_escalation_reason:false}});
  writeFileSync(file,JSON.stringify({config,key:'role-process'}));
  const crash=spawnSync(process.execPath,[worker,'crash',f.path,file],{encoding:'utf8',windowsHide:true});assert.equal(crash.status,39,crash.stderr);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM role_contract_versions').get()?.n,0);assert.equal(f.db.prepare("SELECT key FROM command_receipts WHERE key='role-process'").get(),undefined);
  const commit=spawnSync(process.execPath,[worker,'commit',f.path,file],{encoding:'utf8',windowsHide:true});assert.equal(commit.status,0,commit.stderr);const saved=JSON.parse(commit.stdout) as {id:string};
  assert.ok(f.db.prepare('SELECT id FROM role_contract_versions WHERE id=?').get(saved.id));
  const retry=spawnSync(process.execPath,[worker,'commit',f.path,file],{encoding:'utf8',windowsHide:true});assert.equal(retry.status,0,retry.stderr);assert.equal((JSON.parse(retry.stdout) as {id:string}).id,saved.id);
  assert.throws(()=>f.db.prepare('UPDATE role_contract_versions SET data=data WHERE id=?').run(saved.id),/Append-only/);assert.throws(()=>f.db.prepare('DELETE FROM role_contract_versions WHERE id=?').run(saved.id),/Append-only/);
});

test('two independent processes register one immutable Role version under the same receipt',async t=>{
  const f=executionFixture(t),file=join(f.directory,'concurrent-role.json'),worker=fileURLToPath(new URL('../fixtures/role-context-process-worker.js',import.meta.url));
  const config=defaultRoleContractConfig('PROJECT_MANAGER',{project_id:f.project.id,role_id:'pm',permission_scope:{task_ids:[f.task.id],workspace_aliases:[],read_roots:[],write_roots:[]},model_routing_policy:{policy:'COST_FIRST',allowed_profile_ids:['configured'],requires_escalation_reason:false}});writeFileSync(file,JSON.stringify({config,key:'concurrent-role'}));
  const run=()=>new Promise<{code:number|null;output:string;error:string}>((resolve,reject)=>{const child=spawn(process.execPath,[worker,'commit',f.path,file],{windowsHide:true});let output='',error='';child.stdout.on('data',b=>output+=String(b));child.stderr.on('data',b=>error+=String(b));child.once('error',reject);child.once('exit',code=>resolve({code,output,error}));});
  const results=await Promise.all([run(),run()]);for(const r of results)assert.equal(r.code,0,r.error);assert.equal((JSON.parse(results[0]!.output) as {id:string}).id,(JSON.parse(results[1]!.output) as {id:string}).id);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM role_contract_versions').get()?.n,1);assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
});
