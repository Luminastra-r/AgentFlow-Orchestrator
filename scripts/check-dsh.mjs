// npm run test:plugin -- <absolute path to @deepseek-ai/dsh/lib/bin.js>
// All model responses and project writes stay in an isolated fixture.
import {teamFixture} from './team-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { once } from 'node:events';
const entry = process.argv[2] || process.env.AGENTFLOW_DSH_ENTRY;
if (!entry || !existsSync(entry)) throw Error('Specify the path to @deepseek-ai/dsh/lib/bin.js');
const solo=process.argv.includes('--single');
const home=resolve('.test-data',solo?'solo-verify':'team-verify',String(Date.now()));
const profile=resolve(home,'profiles/web');
if(process.env.npm_execpath) {
  const npm=(...args)=>execFileSync(process.execPath,[process.env.npm_execpath,...args],{encoding:'utf8',windowsHide:true});
  const file=npm('pack','--ignore-scripts','--pack-destination','dist','--silent').trim();
  mkdirSync(profile,{recursive:true});
  writeFileSync(resolve(profile,'package.json'),JSON.stringify({
    name:'dsh-profile-web',private:true,
    dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','agentflow-orchestrator']}}
  }));
  npm('install','--prefix',profile,'--cache',resolve('.npm-cache'),'--offline','--ignore-scripts','--no-fund','--no-audit',resolve('dist',file));
}
mkdirSync('.screenshots',{recursive:true});
const fixture=await teamFixture(home);
const teams=resolve(dirname(entry),'../../dsh-experimental-agent-team-profile/cordis.patch.yml');
const server=spawn(process.execPath,[entry,'web',...(solo?[]:['--patch',teams]),'--patch',fixture.overlay,'--no-open','--port','0'],{
  windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,DEEPSEEK_API_KEY:'',DSH_HOME:home,AGENTFLOW_FIXTURE_KEY:'fixture',AGENTFLOW_HOME:resolve(home,'tasks-'+Date.now())}
});
let browser;
try {
  const address=await new Promise((done,fail)=>{
    const timeout=setTimeout(()=>fail(Error('DSH boot timeout')),40000);
    for(const stream of [server.stdout,server.stderr])stream.on('data',buf=>{
      const url=buf.toString().match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/);
      if(url){clearTimeout(timeout);done(url[0]);}
      else if(/agentflow|error/i.test(buf.toString())) console.log(buf.toString().slice(0,450));
    });
    server.on('exit',()=>{clearTimeout(timeout);fail(Error('DSH exited'));});
  });
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1400,height:880}});
  page.setDefaultTimeout(6000);
  page.on('pageerror',e=>console.log('Page error',e.message.slice(0,420)));
  page.on('console',c=>{if(c.type()==='error'||/agentflow/i.test(c.text()))console.log(c.text().slice(0,380));});
  let sessionId;
  page.on('request',r=>{if(r.url().includes('/api/agentflow.desktop'))sessionId=r.postDataJSON().sessionId;});
  await page.goto(address);
  await page.waitForTimeout(1900);
  const next=page.getByRole('button',{name:'继续',exact:true});
  if(await next.isVisible()) await next.click();
  await page.waitForTimeout(800);
  const dialog=page.getByRole('dialog');
  if(await dialog.count()) {
    // Dismiss the welcome sheet in the temporary profile.
    await page.keyboard.press('Escape');
  }
  await page.waitForTimeout(300);
  await page.getByRole('button',{name:'选择开发模式'}).click();
  await page.locator('.af-pop button').last().click();
  const editor=page.getByRole('dialog',{name:'AgentFlow 长任务'});
  await editor.getByLabel('最终目标').fill('从零开发一个本地记账应用，支持月度统计和 CSV 导出。');
  await editor.getByText('DeepSeek-V4.1-Flash').waitFor();
  if(!solo) await page.screenshot({path:'.screenshots/dsh-composer.png'});
  const rpc=async(action,args={})=>page.evaluate(async q=>{
    const r=await fetch('api/agentflow.desktop',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(q)});
    const data=await r.json();
    if(!r.ok) throw Error(data.error);
    return data;
  },{sessionId,action,...args});
  const info=await rpc('load');
  console.log('Teams',info.teams,info.workspace,info.models.map(m=>m.key));
  assert.equal(info.teams,!solo);
  assert.ok(info.workspace.startsWith(fixture.dir));
  const planner=info.models.find(m=>m.providerId==='fixturelead').key;
  const builder=info.models.find(m=>m.providerId==='fixturedev').key;
  assert.ok(planner && builder);
  await editor.getByRole('button',{name:'生成计划'}).click();
  const panel=page.locator('.af-panel:visible');
  const confirm=panel.getByRole('button',{name:'确认并开始开发'});
  await confirm.waitFor({timeout:12000}).catch(async e=>{console.log((await panel.innerText()).slice(0,470));throw e;});
  if(!solo) await page.screenshot({path:'.screenshots/dsh-plan.png'});
  await confirm.click();
  await page.getByRole('button',{name:'返回 DSH',exact:true}).click();
  await page.getByText('普通开发',{exact:true}).first().waitFor();
  for(let n=0;n<43;n++){
    await page.waitForTimeout(1000);
    const {session:s}=await rpc('status');
    if(!s.run) continue;
    if(n%5===0) console.log(s.run.state,s.run.steps.map(t=>[t.status,t.reason?.slice(0,150)]));
    if(n===1 && !solo) await page.screenshot({path:'.screenshots/dsh-running.png'});
    if(!s.run.running) {
      assert.equal(s.run.state,'ready',s.run.reason);
      assert.equal(s.run.members.length,solo?1:3);
      assert.equal(fixture.max(),solo?1:3);
      assert.ok(fixture.calls.filter(c=>!c.title).every(c=>c.model===(c.step?'deepseek-flash':'fixture-pro')));
      assert.ok(fixture.calls.some(c=>c.review));
      assert.ok(fixture.calls.some(c=>c.denied),'expected DSH to refuse an unplanned write');
      assert.equal(existsSync(resolve(s.run.location,'unexpected.mjs')),false);
      assert.ok(s.run.usage.some(u=>u.role==='主会话' && u.input>0));
      await panel.getByRole('button',{name:'验收并应用'}).waitFor();
      await panel.getByRole('button',{name:'文件变更'}).click();
      await panel.getByText('刷新变更').waitFor();
      const output=resolve(info.workspace,'src/total.mjs');
      assert.equal(existsSync(output),false,'source changed before user acceptance');
      async function accept() {
        await panel.getByRole('button',{name:'验收并应用'}).click();
        await panel.getByRole('button',{name:'新建任务'}).waitFor().catch(async e=>{
          console.log('After acceptance:',(await panel.innerText()).slice(0,550));throw e;
        });
        assert.equal(readFileSync(output,'utf8').trim(),'export const v=3;');
        assert.equal((await rpc('status')).session.phase,'applied');
      }
      if(solo) {await accept(); console.log('Single DSH developer passed'); break;}
      await page.screenshot({path:'.screenshots/dsh-ready.png'});
      await panel.getByText('查看团队',{exact:false}).click();
      const team=page.getByRole('button',{name:'智能体团队',exact:true});
      await team.click();
      await page.getByText('dev-1',{exact:true}).first().waitFor();
      await page.screenshot({path:'.screenshots/dsh-team.png'});
      await page.keyboard.press('Escape');
      await page.getByText('返回 AgentFlow 任务',{exact:true}).click();
      await panel.getByRole('button',{name:'验收并应用'}).waitFor();
      await panel.getByRole('button',{name:/开发成员 1/}).click();
      await page.getByText('返回 AgentFlow 任务',{exact:true}).click();
      await accept();
      console.log('Native team integration passed');
      break;
    }
    if(n===42)throw Error('Execution timed out');
  }
} finally {
  fixture.close();
  await browser?.close();
  if(server.exitCode===null) {server.kill();await once(server,'exit');}
}
