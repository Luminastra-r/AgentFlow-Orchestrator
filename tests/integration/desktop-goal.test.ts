import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { DesktopSession } from '../../src/desktop/service.js';
import { applyDelivery, baseline, compileGoal, GoalDraft, snapshot } from '../../src/desktop/goal.js';
import { planningSession, bootstrapProject } from '../../src/application/setup/bootstrap.js';
import { admitPatch } from '../../src/domain/agents/patch-admission.js';
import { cleanTestEnv, executeFixedCheck } from '../../src/application/autonomy/checks.js';

const draft=GoalDraft.parse({title:'算数工具', approach:'原生 ESM', instructions:'node --test',
  steps:['add','subtract','multiply','divide'].map((f,i)=>({title:f,deliverable:'实现 '+f,acceptance:'返回正确结果',
    files:['src/'+f+'.mjs'], test:`import assert from 'node:assert/strict';import {v} from '../src/${f}.mjs'; assert.equal(v, ${i});`}))});
const goal='从零开始开发算数工具';
const model={providerId:'deepseek',model:'deepseek-flash',protocol:'openai-completions' as const,baseUrl:'https://api.deepseek.com',credentialEnv:'DEEPSEEK_API_KEY'};
const temp=()=>mkdtempSync(join(tmpdir(),'agentflow-ui-'));

test('Empty project: metered planning context can be reopened and a 4-step approved draft compiled without another request',async()=>{
  const root=temp(), repo=join(root,'repo');
  const paths={evidenceRoot:join(root,'evidence'),worktreesRoot:join(root,'worktrees'),integrationRoot:join(root,'integrated')};
  const info={projectName:'test',repositoryPath:repo,models:{planner:model,builder:model}};
  const {checks,proposal,writablePaths}=compileGoal(goal,draft,'abcdef12');
  mkdirSync(repo);
  const db=openDatabase(join(root,'db'));
  try {
    migrate(db,acceptanceMigrations);
    const {project}=planningSession(db, info, paths);
    baseline(repo,checks);
    const result=await bootstrapProject(db,{...info,goal,requirements:proposal.requirements,writablePaths,
      sourcePaths:checks.map(c=>c.testPath),checks:checks.map(({testPath,requirements,description})=>({testPath,requirements,description})),
      milestoneTitles:['A','B'],policy:{minTasks:2,maxTasks:12}},
      {...paths,generateOverride:async()=>({text:JSON.stringify(proposal),model:model.model,provider:model.providerId,usage:null,usageSource:'UNAVAILABLE'})});
    assert.equal(result.projectId,project.id);
    assert.deepEqual(result.formal.contract.createPaths,writablePaths);
    assert.equal(result.taskKeys.length,4);
    const file=writablePaths[0]!;
    const patch='*** Begin Patch\n*** Add File: '+file+'\n+export const v=0;\n*** End Patch';
    const request={workspaceRoot:repo,patch,allowedWritePaths:writablePaths};
    assert.equal(admitPatch(request).ok,false);
    assert.equal(admitPatch({...request,allowedCreatePaths:writablePaths}).ok,true);
    assert.equal(admitPatch({...request,allowedCreatePaths:['src/unrelated.js']}).ok,false);
    mkdirSync(join(repo,'src'));
    writeFileSync(join(repo,file),'export const v=0;');
    assert.equal(admitPatch({...request,allowedCreatePaths:writablePaths}).ok,false);
    const check=executeFixedCheck(proposal.tasks[0]!.requiredChecks[0]!,[{root:repo,snapshotPath:file}]);
    assert.equal(check.passed,true,check.detail);
  } finally { db.close(); }
});

test('Session isolates ordinary drafts, asks for missing information, persists a revised plan and rejects stale approval',async()=>{
  const root=temp(),workspace=join(root,'work');
  mkdirSync(workspace);
  writeFileSync(join(workspace,'.env'),'NOT_FOR_PLANNING');
  const before=process.env.AGENTFLOW_TEST_KEY;
  process.env.AGENTFLOW_TEST_KEY='test-only';
  try {
    const catalog=async()=>[{id:'demo',name:'demo',models:[{id:'flash',name:'Flash'}]}];
    let calls=0;
    const app=new DesktopSession(root,workspace,'one',catalog,async prompt=>{
      assert.ok(!prompt.includes('NOT_FOR_PLANNING'));
      return {text:JSON.stringify(++calls===1?{question:'输出格式？'}:draft),usage:null,provider:'demo',model:'flash',usageSource:'UNAVAILABLE'};
    });
    await app.request({action:'settings',settings:{connections:[{...model,providerId:'demo',model:'flash',credentialEnv:'AGENTFLOW_TEST_KEY'}],entry:'',billingAttestation:'',acceptSharedPrincipalRisk:false}});
    const req={action:'plan',goal,planner:'demo/flash',builder:'demo/flash'};
    const first=await app.request(req);
    assert.equal(first.session?.phase,'question');
    assert.match(first.session!.models.builder.providerId,/^agentflow-/);
    assert.equal(first.session!.models.builder.model,'flash');
    assert.equal(first.session!.models.planner.providerId,'demo');
    const second=await app.request({...req,id:first.session?.id,feedback:'JSON'});
    assert.equal(second.session?.phase,'draft',second.session?.error);
    await assert.rejects(app.request({action:'approve',id:first.session?.id}),/已更新/);
    assert.equal((await new DesktopSession(root,workspace,'one',catalog).request({action:'status'})).session?.id,second.session?.id);
    assert.equal((await new DesktopSession(root,workspace,'two',catalog).request({action:'status'})).session,null);
    assert.deepEqual(readdirSync(workspace),['.env']);
  } finally { if(before===undefined) delete process.env.AGENTFLOW_TEST_KEY; else process.env.AGENTFLOW_TEST_KEY=before; }
});

test('Sidebar restores interrupted runs and reads tasks, settled usage and evidence from the host database', async()=>{
  const home=temp(), workspace=temp();
  const original=new DesktopSession(home,workspace,'saved',async()=>[]);
  const fresh=await original.request({action:'load'});
  assert.ok('models' in fresh && fresh.models.some(m=>m.model==='deepseek-flash'));
  await original.request({action:'reset'});
  const directory=join(home,readdirSync(home)[0]!);
  const id='691b9ac0-2dbd-4fd4-8598-a1cc2f5d8180';
  const root=join(directory,id);
  mkdirSync(root);
  const db=openDatabase(join(root,'agentflow.db'));
  try { migrate(db,acceptanceMigrations); } finally { db.close(); }
  writeFileSync(join(directory,'current.json'),JSON.stringify({id,goal,phase:'active',draft,models:{planner:model,builder:model}}));
  writeFileSync(join(root,'agentflow.status.json'),JSON.stringify({state:'STOPPED',reason:'stopped by operator'}));
  const session=new DesktopSession(home,workspace,'saved',async()=>[]);
  const status=await session.request({action:'status'});
  assert.equal(status.session?.run?.state,'interrupted');
  assert.equal(status.session?.run?.reason,'stopped by operator');
  assert.equal(status.session?.run?.steps.length,4);
  assert.deepEqual(status.session?.run?.usage,[]);
  assert.deepEqual(status.session?.run?.activity,[]);
});

test('Generated tests do not inherit the two selected model credentials',()=>{
  const previous=process.env;
  try {
    process.env={...previous, AGENTFLOW_MODEL_CREDENTIAL_NAMES:'TEST_PLANNER_KEY,TEST_BUILDER_TOKEN', TEST_PLANNER_KEY:'first',TEST_BUILDER_TOKEN:'second'};
    const env=cleanTestEnv();
    assert.equal(env.TEST_PLANNER_KEY,undefined);
    assert.equal(env.TEST_BUILDER_TOKEN,undefined);
    assert.equal(process.env.TEST_BUILDER_TOKEN,'second');
  } finally { process.env=previous; }
});

test('Acceptance checks every conflict before writing and never overwrites ordinary DSH changes',()=>{
  const workspace=temp(),privateRepo=temp();
  writeFileSync(join(workspace,'old.js'),'baseline');
  const {hashes}=snapshot(workspace,privateRepo);
  writeFileSync(join(workspace,'old.js'),'user edits');
  writeFileSync(join(privateRepo,'old.js'),'new value');
  writeFileSync(join(privateRepo,'new.js'),'new file');
  const apply=()=>applyDelivery(workspace,privateRepo,['new.js','old.js'],hashes);
  assert.throws(apply,/普通开发/);
  assert.ok(!existsSync(join(workspace,'new.js')));
  writeFileSync(join(workspace,'old.js'),'baseline');
  apply();apply();
  assert.equal(readFileSync(join(workspace,'old.js'),'utf8'),'new value');
  assert.ok(!GoalDraft.safeParse({...draft,steps:[draft.steps[0],draft.steps[0]]}).success);
  assert.ok(!GoalDraft.safeParse({...draft,steps:[{...draft.steps[0],files:['../out']},draft.steps[1]]}).success);
});
