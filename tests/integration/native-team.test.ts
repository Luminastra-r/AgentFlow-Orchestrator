import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {NativeSession,type NativeDsh} from '../../src/desktop/native.js';
import {GoalDraft,schedule} from '../../src/desktop/goal.js';
import {isFlash} from '../../src/desktop/models.js';

const draft=GoalDraft.parse({title:'演示',approach:'ESM',instructions:'node --test',
  steps:['a','b','c','d'].map((key,i)=>({id:key,dependsOn:i===3?['a','b']:[],title:'实现 '+key,
    deliverable:key,files:['src/'+key+'.mjs'],acceptance:'导出 '+i,
    test:"import assert from 'node:assert/strict'; import {n} from '../src/"+key+".mjs'; assert.equal(n,"+i+");"}))});
function fixture(teams=true,repair=false) {
  const home=mkdtempSync(join(tmpdir(),'af-team-')), workspace=join(home,'work');
  mkdirSync(workspace);
  const calls:string[]=[],board=new Map<string,string[]>();
  let active=0,max=0,bad=repair;
  const dsh:NativeDsh={
    async catalog(){return {teams,groups:[{id:'custom',name:'自定义',models:[{id:'pro',name:'Planner'}]},
      {id:'third-party',name:'第三方',models:[{id:'deepseek-flash',name:'DeepSeek V4.1 Flash'}]}]};},
    async connect(root,models,leadId) {
      assert.equal(models.builder.providerId,'third-party');
      assert.equal(models.planner.providerId,'custom');
      return {leadId:leadId||'root',
        async ask(body){
          const {step}=JSON.parse(body);
          if(!step)return JSON.stringify(draft);
          calls.push('review:'+step.id);
          if(bad){bad=false;return JSON.stringify({decision:'repair',detail:'再检查一次'});}
          return JSON.stringify({decision:'pass'});
        },
        async createTask(key,_step,deps){board.set(key,deps);return key;},
        async complete(key){calls.push('done:'+key);},
        async build(member,_task,files,body,linked,signal) {
          const key=JSON.parse(body).stepId;
          calls.push('build:'+key);
          if(key==='d' && teams) assert.ok(calls.includes('done:a') && calls.includes('done:b'));
          linked(member.name+'-id');
          max=Math.max(max,++active);
          try{
            await wait(55,undefined,{signal});
            mkdirSync(join(root,'src'),{recursive:true});
            writeFileSync(join(root,files[0]!),'export const n='+'abcd'.indexOf(key)+';');
            return 'ok';
          }finally{active--;}
        },
        stop(){}
      };
    }
  };
  const open=()=>new NativeSession(home,workspace,'original',dsh);
  const app=open();
  async function begin(){
    const {session}=await app.request({action:'plan',planner:'["custom","pro"]',builder:'["third-party","deepseek-flash"]',goal:'空目录演示'});
    assert.equal(session?.phase,'draft',session?.error);
    const id=session!.id;
    assert.deepEqual(readdirSync(workspace),[]);
    await app.request({action:'approve',id});
    return id;
  }
  return {app,open,begin,calls,board,workspace,max:()=>max};
}
async function settled(app:NativeSession) {
  for(let i=0;i<550;i++) {
    const {session}=await app.request({action:'status'});
    if(!session?.run?.running)return session!.run!;
    await wait(50);
  }
  throw Error('timeout');
}

test('Development uses the Flash role from DSH, including custom provider aliases',async()=>{
  assert.equal(isFlash({displayName:'DeepSeek V4.1 Flash',model:'proxy-route-2'}),true);
  assert.equal(isFlash({displayName:'自定义模型',model:'vendor/deepseek-v4.1-flash'}),true);
  assert.equal(isFlash({displayName:'DeepSeek',model:'deepseek-flash'}),true);
  const {app}=fixture();
  await assert.rejects(app.request({action:'plan',planner:'["custom","pro"]',builder:'["custom","pro"]',goal:'测试'}),/Flash/);
});

test('Native DAG keeps independent steps parallel and sequences colliding writes and legacy steps',()=>{
  const copy=structuredClone(draft);
  copy.steps[1]!.files=['src/A.mjs'];
  assert.deepEqual(schedule(copy).map(s=>s.dependsOn),[[],['a'],[],['a','b']]);
  delete copy.steps[2]!.dependsOn;
  assert.deepEqual(schedule(copy)[2]!.dependsOn,['b']);
  copy.steps[0]!.dependsOn=['d'];
  assert.equal(GoalDraft.safeParse(copy).success,false);
});
test('Native team maps three members to an actual dependency graph and applies only a reviewed snapshot',async()=>{
  const f=fixture(true,true),id=await f.begin();
  const run=await settled(f.app);
  assert.equal(run.state,'ready',run.reason);
  assert.equal(f.max(),3);
  assert.equal(run.repairs,1);
  assert.equal(run.members.length,3);
  assert.deepEqual(f.board.get('d'),['a','b']);
  for(const key of 'abcd')assert.ok(f.calls.indexOf('done:'+key)>f.calls.indexOf('review:'+key));
  assert.equal(run.activity.filter(e=>e.kind==='TEST_REPORT' && e.passed).length,6);
  assert.equal(existsSync(join(f.workspace,'src')),false);
  await f.open().request({action:'apply',id});
  assert.equal(readFileSync(join(f.workspace,'src','d.mjs'),'utf8'),'export const n=3;');
});
test('Absent Teams uses one DSH developer. Pause drains and restart does not duplicate accepted steps',async()=>{
  const f=fixture(false),id=await f.begin();
  await f.app.request({action:'pause',id});
  const paused=await settled(f.app);
  assert.equal(paused.state,'paused');
  assert.equal(paused.steps[0]!.accepted,true);
  const reopened=f.open();
  await reopened.request({action:'resume',id});
  const run=await settled(reopened);
  assert.equal(run.state,'ready',run.reason);
  assert.equal(f.max(),1);
  assert.equal(f.board.size,0);
  assert.equal(f.calls.filter(c=>c==='build:a').length,1);
  writeFileSync(join(run.location,'src/a.mjs'),'changed after review');
  await assert.rejects(reopened.request({action:'apply',id}),/变化/);
});
test('Stopping a native team drains active calls and leaves the project untouched',async()=>{
  const f=fixture(),id=await f.begin();
  await f.app.request({action:'stop',id});
  const run=await settled(f.app);
  assert.equal(run.state,'interrupted');
  assert.deepEqual(readdirSync(f.workspace),[]);
});
