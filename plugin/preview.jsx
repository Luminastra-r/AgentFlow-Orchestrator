import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {createFlow, Mode, Dock, Panel, Icon, styles} from './ui.jsx';
import css from './preview.css';

const model=(name,id)=>({providerId:'deepseek',model:id,displayName:name,key:'deepseek/'+id,group:'DeepSeek',available:true});
const models=[model('DeepSeek Pro','deepseek-pro'),model('DeepSeek V4.1 Flash','deepseek-flash')];
let session=null,tick,step=0,open;
const wait=ms=>new Promise(done=>setTimeout(done,ms));
function advance(){
  clearInterval(tick);
  const run=session.run;
  run.state='running';run.running=true;
  function schedule(){
    const size=step===0?1:Math.min(session.team?session.maxParallelMembers:1,run.steps.length-step);
    run.members=Array.from({length:size},(_,i)=>({name:'dev-'+(i+1),step:step+i,sessionId:'m'+i}));
    for(const m of run.members) Object.assign(run.steps[m.step],{status:'RUNNING',member:m.name});
  }
  schedule();
  tick=setInterval(()=>{
    if(run.steps[step].status==='RUNNING') for(const m of run.members)run.steps[m.step].status='REVIEW';
    else {
      for(const m of run.members){
        Object.assign(run.steps[m.step],{accepted:true,status:'COMPLETED'});
        run.activity.unshift({kind:'TEST_REPORT',at:new Date().toISOString(),step:m.step+1,passed:true,detail:session.draft.steps[m.step].acceptance});
        delete m.step;step++;
      }
      if(step===run.steps.length){run.state='ready';run.running=false;clearInterval(tick);}
      else schedule();
    }
    flow.refresh();
  },2300);
}
const demoGoal='从零开发一个本地记账应用，支持收支记录、分类统计、月度报表和 CSV 导出。';
async function rpc(q){
  if(q.action==='plan'){
    const previous=session?.draft;
    session={goal:q.goal,id:crypto.randomUUID(),models:{planner:models.find(m=>m.key===q.planner),builder:models.find(m=>m.key===q.builder)},phase:'planning',progress:'正在拆解任务'};
    await wait(900);
    session.phase='draft';session.previous=previous;
    session.team=q.executionMode==='smart';session.maxParallelMembers=q.maxParallelMembers;session.leadSessionId='demo-lead';
    const titles=['初始化项目与数据结构','实现收支记录与分类','生成月度统计报表','导出 CSV 文件'];
    if(q.feedback) titles.push(q.feedback);
    session.draft={title:'本地记账应用',approach:'使用 Node.js 和 SQLite 存储账目，浏览器展示月度收支。',assumptions:['默认仅在本机使用，无需注册账号。'],instructions:'演示任务已完成，真实项目将显示运行说明。',steps:titles.map((title,i)=>({
      id:'step-'+(i+1),dependsOn:i?['step-1']:[],title,deliverable:['创建数据库并定义账目、类别与金额字段。','支持按日期新增、编辑和删除收支记录。','按自然月聚合收入、支出和结余。','按所选日期范围生成 CSV 文件。'][i]||title,
      acceptance:['重复初始化不会清空记录。','编辑后列表与账户余额保持一致。','跨月记录分别归入对应月份。','包含逗号的分类可正确导出。'][i]||'验收测试通过',
      files:['src/'+(['database','entries','report','export'][i]||'extra')+'.js'],test:'// 演示用例 · 实际任务会展示完整的测试代码。'
    }))};
  }
  if(q.action==='approve'){step=0;session.phase='active';session.run={steps:session.draft.steps.map(()=>({status:'PENDING'})),actions:[],usage:[],location:'本地演示目录',running:true,activity:[]};advance();}
  if(['pause','stop'].includes(q.action)){clearInterval(tick);session.run.state=q.action==='pause'?'paused':'interrupted';session.run.running=q.action==='pause';}
  if(q.action==='repair'){
    session.run.actions=[];
    session.run.repairs=1;
    session.run.steps[step].status='RUNNING';
    advance();
  }
  if(q.action==='resume')advance();
  if(q.action==='reset')session=null;
  if(q.action==='apply')session.phase='applied';

  if(q.action==='diff')return {diff:'演示变更\n'+session.run.steps.flatMap((s,i)=>s.accepted?session.draft.steps[i].files:[]).join('\n')};
  return {session:structuredClone(session),settings:{},teams:true,native:true,models,workspace:'~/Projects/ledger'};
}
const flow=createFlow('preview',rpc,()=>open(true),target=>flow.set({error:target==='session'?'演示模式 · 安装后可打开 DSH 原生会话。':'演示模式 · 请在 DSH 设置中配置模型。'}));
flow.set({goal:demoGoal,front:true,feedback:'',planner:models[0].key,builder:models[1].key,executionMode:'smart',maxParallelMembers:3});
const props={getFlow:()=>flow};
function simulateIssue(){
  const run=session.run;
  clearInterval(tick);
  run.state='blocked';
  run.steps[step].status='BLOCKED';
  run.actions=[{requestId:crypto.randomUUID(),options:[{option:'AUTHORIZE_REPAIR'}],
    problem:'本步未通过验收，自动修复未能解决同一个问题。可授权再修复一次，或停止后调整计划。'}];
  run.activity??=[];
  run.activity.unshift({step:step+1,at:new Date().toISOString(),kind:'TEST_REPORT',passed:false,detail:session.draft.steps[step].acceptance});
  flow.refresh();
  open(true);
}
function Demo(){
  const [panel,setPanel]=useState(true);
  open=setPanel;
  const active=React.useSyncExternalStore(flow.subscribe,flow.get).session?.run?.state==='running';
  return <div className="demo">
    <style>{styles+css}</style>
    <main><nav><Icon name="flow" size={21}/><b>AgentFlow</b><span>交互预览 · 模拟记账任务</span>
      {active && <button onClick={simulateIssue}>模拟异常</button>}
      <button onClick={()=>document.body.toggleAttribute('data-ds-dark-theme')}>切换主题</button>
      <button onClick={()=>setPanel(!panel)}>任务面板</button></nav>
      <section><div className="intro"><div className="brand"><Icon name="flow" size={31}/></div>
        <h1>从一个目标开始</h1><p>体验自动规划、逐步开发和成果验收。<br/>本预览使用固定示例，不联网或修改项目。</p></div>
        <div className="composer"><Dock {...props}/><div className="native"><textarea placeholder="DSH 普通会话草稿（仅预览）"/><div><Mode {...props}/><span>DeepSeek V4.1 Flash</span></div></div></div>
      </section>
    </main>
    {panel&&<aside><div className="tabs">任务面板<button aria-label="关闭面板" onClick={()=>setPanel(false)}><Icon name="close"/></button></div><Panel {...props}/></aside>}
  </div>;
}
createRoot(document.getElementById('app')).render(<Demo/>);
