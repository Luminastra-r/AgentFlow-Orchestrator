import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import styles from './style.css';
import { isFlash } from '../src/desktop/models.ts';

const paths = {
  flow: 'M6 8v8m3-12h6a3 3 0 0 1 3 3v9M9 20h6M6 2a3 3 0 1 0 .01 6A3 3 0 0 0 6 2M6 16a3 3 0 1 0 .01 6A3 3 0 0 0 6 16M18 16a3 3 0 1 0 .01 6A3 3 0 0 0 18 16',
  down:'m6 9 6 6 6-6', right:'m9 6 6 6-6 6', arrow:'M4 12h16m-6-6 6 6-6 6',
  close:'m6 6 12 12M6 18 18 6', tick:'m5 12 4 4 10-10', more:'M5 12h.1M12 12h.1M19 12h.1',
  settings:'M3 6h4m4 0h10M3 17h9m4 0h5M9 3.7a2.3 2.3 0 1 0 .01 4.6A2.3 2.3 0 0 0 9 3.7M14 14.7a2.3 2.3 0 1 0 .01 4.6a2.3 2.3 0 0 0-.01-4.6',
  pause:'M8 6v12M16 6v12',play:'M7 4v16l13-8Z',stop:'M5 5h14v14H5Z',
  plan:'M9 4H5v16h14V4h-4M9 2h6v4H9ZM9 11h6m-6 4h4',
  code:'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16', alert:'M12 8v5m0 3h.01M12 2a10 10 0 1 0 .01 20A10 10 0 0 0 12 2',
  search:'M10 3a7 7 0 1 0 .01 14A7 7 0 0 0 10 3m5 12 6 6', plus:'M12 5v14M5 12h14',
  back:'M19 12H5m6-6-6 6 6 6', file:'M5 3h9l5 5v13H5ZM14 3v6h5M8 13h8m-8 4h6'
};
export function Icon({name, size=16}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name==='more'?3:1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]}/></svg>;
}
const states = { planning:'制定计划中', question:'需要补充', draft:'待确认', starting:'准备环境', running:'开发中', paused:'已暂停', pausing:'暂停中', stopping:'停止中', waiting:'等待执行时段', blocked:'需要处理', interrupted:'运行中断', ready:'等待验收', applied:'已应用', error:'需要处理' };
const taskStates = { PENDING:'待开始', READY:'待执行', DISPATCHING:'分派中', RUNNING:'开发中', REVIEW:'测试与审查', BLOCKED:'需要处理', FAILED:'未通过', COMPLETED:'待核验', PAUSED:'已暂停', CANCELLED:'已取消' };
const keyOf = spec => spec && spec.providerId + '/' + spec.model;
const pretty = spec => spec?.displayName || spec?.model;
function progress(s) {
  const state = s?.phase === 'active' ? s.run.state : s?.phase;
  const done = s?.run?.steps.filter(t => t?.accepted).length || 0;
  const total = s?.draft?.steps.length || 0;
  return { state, done, total, label: state === 'running' && done === total ? '集成验证中' : states[state] };
}

// Session-scoped state is shared by the input, progress strip and sidebar, including detached tabs.
export function createFlow(id, rpc, open, navigate=()=>{}) {
  const storage = 'agentflow:' + id;
  const saved = JSON.parse(localStorage.getItem(storage) || '{}');
  const pref = JSON.parse(localStorage.getItem('agentflow:models') || '{}');
  let data = { goal:'', feedback:'', executionMode:'smart', maxParallelMembers:3, ...saved, ...pref, front:false, models:[], page:'main', error:'', busy:false };
  const listeners = new Set();
  let timer, seq=0;
  function set(change) {
    data = { ...data, ...change };
    if ('goal' in change || 'feedback' in change) localStorage.setItem(storage, JSON.stringify({goal:data.goal,feedback:data.feedback}));
    if ('planner' in change || 'builder' in change || 'executionMode' in change || 'maxParallelMembers' in change)
      localStorage.setItem('agentflow:models', JSON.stringify({planner:data.planner,builder:data.builder,executionMode:data.executionMode,maxParallelMembers:data.maxParallelMembers}));
    for (const fn of listeners) fn();
  }
  async function refresh(load=false) {
    const at = ++seq;
    try {
      const result = await rpc({action:load?'load':'status'});
      if (at !== seq) return;
      if (result.models) {
        const available = result.models.filter(m => m.available);
        const choose = (key, pattern) => result.models.find(m => m.key===key)?.key || available.find(m => pattern.test(pretty(m)))?.key ||
          result.models.find(m => pattern.test(pretty(m)))?.key || available[0]?.key || result.models[0]?.key;
        result.planner = choose(data.planner, /pro|reason|opus/i);
        const developers = available.filter(isFlash);
        result.builder = (developers.find(m=>m.key===data.builder) || developers[0])?.key;
      }
      set({...result, disconnected:''});
    } catch(e) { if (at === seq) set({disconnected:e.message}); }
  }
  async function action(name, args={}) {
    if (data.busy) return;
    ++seq;
    set({ busy:name,error:'',diff:null });
    try {
      const response = await rpc({ action:name,id:data.session?.id,...args });
      ++seq;
      set({...response,page:'main',editing:false,confirmStop:false});
      if (name==='plan' && response.session?.phase !== 'error') set({ feedback:'' });
      if (name==='reset') set({goal:'',feedback:'',front:true});
      if (name==='settings') await refresh(true);
    } catch(e) {set({error:e.message});}
    finally {set({busy:false});}
  }
  function enter() {set({front:true,page:'main',error:''});open();void refresh(true);}
  return {
    get:()=>data, set, refresh, action, enter, open, navigate,
    subscribe(fn) {
      listeners.add(fn);
      if (listeners.size === 1) {
        void refresh();
        timer = setInterval(()=> {
          if (data.busy==='plan' || ['planning','active','starting'].includes(data.session?.phase)) void refresh();
        },2400);
      }
      return ()=>{listeners.delete(fn);if(!listeners.size)clearInterval(timer);};
    }
  };
}
function useFlow(getFlow) {
  const flow=getFlow();
  return [flow,useSyncExternalStore(flow.subscribe,flow.get)];
}
function Button({icon,children,kind='',...rest}) {
  return <button type="button" className={'af-btn '+kind} {...rest}>{icon && <Icon name={icon}/>}{children}</button>;
}
function Alert({children}) {return <div className="af-alert" role="alert"><Icon name="alert"/><div>{children}</div></div>;}
function activity(run, index) {
  if (!run?.currentStep?.startsWith('step-'+(index+1)+':')) return '';
  const phase = run.currentStep.split(':')[1];
  if (phase.includes('repair')) return '正在修复 · 第 '+phase.split('-').at(-1)+' 轮';
  if (phase.startsWith('review')) return '正在独立审查';
  if (phase.startsWith('gate')) return '正在核验测试结果';
  if (phase.startsWith('continue')) return '继续开发';
  return ({builder:'正在编写代码',collect:'收集成果与测试', 'plan-reuse':'读取已批准计划'})[phase] || '';
}

function Mode({getFlow}) {
  const [flow,d]=useFlow(getFlow);
  const ref=useRef(null), editor=useRef(null), anchor=useRef(null);
  const [editing,showEditor]=useState(false);
  function select(on) {
    ref.current.hidePopover();
    if (!on) return flow.set({front:false,page:'main'});
    if (d.session || d.busy) return flow.enter();
    flow.set({front:true,page:'main',error:''});
    void flow.refresh(true);
    showEditor(true);
  }
  function launch() {
    showEditor(false);
    flow.open();
  }
  useEffect(()=>{
    if(!editing) return;
    const node=editor.current;
    const position=()=>{
      const rect=anchor.current.getBoundingClientRect();
      const width=Math.min(550,window.innerWidth-24);
      node.style.width=width+'px';
      node.style.left=Math.max(12,Math.min(rect.left-72,window.innerWidth-width-12))+'px';
      node.style.top=Math.max(12,Math.min(rect.bottom-node.offsetHeight+18,window.innerHeight-node.offsetHeight-12))+'px';
    };
    node.showModal();
    node.querySelector('textarea')?.focus();
    const observer=new ResizeObserver(position);
    observer.observe(node);
    window.addEventListener('resize',position);
    return ()=>{observer.disconnect();window.removeEventListener('resize',position);node.close();};
  },[editing]);
  function show(e) {
    const rect=e.currentTarget.getBoundingClientRect(), box=ref.current;
    box.style.left=Math.max(8,Math.min(rect.left,window.innerWidth-292))+'px';
    box.style.bottom=window.innerHeight-rect.top+6+'px';
    box.togglePopover();
  }
  if(d.origin) return null;
  return <div className="af af-mode" ref={anchor}>
    <Button icon={d.front?'flow':'code'} kind={d.front?'ghost blue':'ghost'} onClick={show} aria-label="选择开发模式" aria-haspopup="true">
      <span>{d.front?'AgentFlow':'普通开发'}</span><Icon name="down" size={13}/>
    </Button>
    <div className="af af-pop" ref={ref} popover="auto">
      {[[false,'普通开发','使用 DSH 原生会话','code'],[true,'AgentFlow 接管','拆解目标，自动开发、测试和审查','flow']].map(([on,label,hint,icon])=>
        <button type="button" key={label} onClick={()=>select(on)}>
          <Icon name={icon} size={19}/><span>{label}<small>{hint}</small></span>{on===d.front && <Icon name="tick"/>}
        </button>)}
    </div>
    {editing && <dialog className="af af-panel af-editor" aria-label="AgentFlow 长任务" ref={editor}
      onCancel={()=>{showEditor(false);flow.set({front:false});}}>
      <header><Icon name="flow"/><strong>AgentFlow 接管</strong>
        <Button kind="ghost" icon="close" aria-label="返回普通开发" onClick={()=>{showEditor(false);flow.set({front:false});}}/></header>
      {d.disconnected && <Alert>{d.disconnected}</Alert>}
      {d.settings?<Goal flow={flow} d={d} onLaunch={launch}/>:<div className="af-scroll">读取模型目录…</div>}
    </dialog>}
  </div>;
}
function Dock({getFlow}) {
  const [flow,d]=useFlow(getFlow), s=d.session;
  const {state,done,total,label}=progress(s);
  if (d.origin) return <div className="af-strip af">
    <Button kind="ghost blue" icon="back" onClick={()=>flow.navigate('origin',d.origin)}>返回 AgentFlow 任务</Button></div>;
  if (!s && !d.front) return null;
  return <div className="af af-strip">
    <button type="button" onClick={flow.enter} className="af-stripOpen">
      <Icon name="flow"/><strong>AgentFlow</strong>
      {total>0 && <span>{done}/{total}</span>}
      <span className="af-ellipsis">{state==='running' && done<total ? (s.run.members ? s.run.members.filter(m=>m.step!=null).length+' 名成员工作中 · '+s.draft.title : s.draft.steps[done].title+' · '+(activity(s.run,done)||'执行中')) : (s?.draft?.title || s?.goal || '设置长任务目标')}</span>
      <span className={'af-state '+state}>{d.disconnected?'连接中断':label || '去填写'}</span><Icon name="right"/>
    </button>
    {d.front && <Button kind="ghost" onClick={()=>flow.set({front:false})} title="切回普通开发，任务继续运行">返回 DSH</Button>}
  </div>;
}
function Picker({role,flow,d,onConnect}) {
  const [expanded,toggle]=useState(false), [query,search]=useState('');
  const choice=d.models.find(m=>m.key===d[role]);
  const filtered=d.models.filter(m=>(role==='planner'||isFlash(m)) &&
    (pretty(m)+' '+m.group+' '+m.model).toLowerCase().includes(query.toLowerCase()));
  return <div className="af-picker">
    <button type="button" className="af-row" aria-expanded={expanded} onClick={()=>toggle(!expanded)}>
      <Icon name={role==='planner'?'plan':'code'}/><span>{role==='planner'?'规划与审查':'开发成员'}</span>
      <b className="af-ellipsis" title={choice?.group}>{pretty(choice)||'选择模型'}{choice&&<small>{choice.group}</small>}</b><Icon name="down"/>
    </button>
    {expanded && <div className="af-list" onKeyDown={e=>{if(e.key==='Escape')toggle(false);}}>
      <label className="af-search"><Icon name="search"/><input autoFocus placeholder="搜索模型或提供商" value={query} onChange={e=>search(e.target.value)}/></label>
      {[...new Set(filtered.map(m=>m.group))].map(g=><React.Fragment key={g}><small>{g}</small>
        {filtered.filter(m=>m.group===g).map(m=><button type="button" key={m.key} onClick={()=>{flow.set({[role]:m.key});toggle(false);if(!m.available) onConnect(m);}}>
          <span>{pretty(m)}</span>{m.key===d[role] && <Icon name="tick"/>}<small>{m.available?'可用':'待连接'}</small>
        </button>)}</React.Fragment>)}
      <Button kind="ghost blue" icon="settings" onClick={onConnect}>DSH 模型设置</Button>
    </div>}
  </div>;
}
function Strategy({d,flow,onLaunch}) {
  return <div className="af-section af-strategy">
    <div className="af-rowHead"><h3>执行策略</h3>
      <small className={d.teams?'af-online':''}>{d.teams?'原生团队已启用':'团队未启用'}</small>
    </div>
    <div className="af-options">
      <button type="button" aria-pressed={d.teams && d.executionMode==='smart'} disabled={!d.teams}
        onClick={()=>flow.set({executionMode:'smart'})}>智能调度</button>
      <button type="button" aria-pressed={!d.teams || d.executionMode==='single'}
        onClick={()=>flow.set({executionMode:'single'})}>单成员顺序执行</button>
    </div>
    {d.teams && d.executionMode==='smart' && <div className="af-rowHead af-cap">
      <span>最大并行成员数</span>
      <div><Button kind="ghost" aria-label="减少成员" disabled={d.maxParallelMembers<=1} onClick={()=>flow.set({maxParallelMembers:d.maxParallelMembers-1})}>−</Button>
        <strong>{d.maxParallelMembers}</strong>
        <Button icon="plus" kind="ghost" aria-label="增加成员" disabled={d.maxParallelMembers>=3} onClick={()=>flow.set({maxParallelMembers:d.maxParallelMembers+1})}/></div>
    </div>}
    {!d.teams && <p>当前使用独立 DSH 会话逐步开发。<Button kind="ghost blue" onClick={()=>{onLaunch?.();flow.navigate('plugins');}}>启用智能体团队</Button></p>}
  </div>;
}
function Goal({flow,d,onLaunch}) {
  const s=d.session, revise=!!s && s.phase!=='error';
  const connect=()=>{onLaunch?.();flow.navigate('models');};
  const ready=['planner','builder'].every(role=>d.models.some(m=>m.key===d[role]&&m.available));
  function submit(){
    if(!ready) return connect(d.models.find(m=>[d.planner,d.builder].includes(m.key)&&!m.available));
    flow.set({front:true});
    onLaunch?.();
    flow.action('plan',{goal:revise?s.goal:d.goal,feedback:d.feedback,planner:d.planner,builder:d.builder,
      executionMode:d.executionMode,maxParallelMembers:d.maxParallelMembers});
  }
  return <>
    <div className="af-scroll">
      <h2>{s?.question?'补充一个细节':revise?'调整开发计划':'你想完成什么？'}</h2>
      <p>{s?.question || (revise?s.goal:'写下最终目标，规划模型会拆成可验收的开发步骤。')}</p>
      <textarea rows={6} aria-label={revise?'补充要求':'最终目标'} autoFocus maxLength={revise?2000:3800}
        value={revise?d.feedback:d.goal} onChange={e=>flow.set({[revise?'feedback':'goal']:e.target.value})}
        placeholder={revise?'输入补充说明…':'例如，做一个本地记账工具，支持收支记录、月报与 CSV 导出。'}/>
      <div className="af-section"><h3>模型分工</h3>
        <Picker role="planner" flow={flow} d={d} onConnect={connect}/><Picker role="builder" flow={flow} d={d} onConnect={connect}/>
        {!ready && <p>{!d.builder?'请在 DSH 中配置 DeepSeek V4.1 Flash。第三方模型可在显示名称中标明版本。':'请先在 DSH 中配置规划模型。'}
          <Button kind="ghost blue" onClick={()=>flow.refresh(true)}>刷新目录</Button></p>}
      </div>
      <Strategy d={d} flow={flow} onLaunch={onLaunch}/>
      <div className="af-section"><h3>工作目录</h3><div className="af-path">{d.workspace}</div>
        <p>规划时会发送目标和最多 24 份源码片段给 DSH 规划模型。批准后在独立副本开发。</p>
      </div>
      {s?.error && <Alert>{s.error}</Alert>}
    </div>
    <footer>
      {revise && !s.question && <Button onClick={()=>flow.set({editing:false})}>返回</Button>}
      {(s?.question || s?.phase==='error') && <Button kind="ghost" onClick={()=>flow.action('reset')}>换个目标</Button>}
      <Button kind="primary" disabled={!!d.busy || (ready&&!(revise?d.feedback:d.goal).trim())} onClick={submit}>{ready?'生成计划':'DSH 模型设置'}<Icon name="arrow"/></Button>
    </footer>
  </>;
}
function Roster({s,flow}) {
  const run=s.run;
  if (!run?.members) return null;
  const open=member=>flow.navigate('session',s.leadSessionId,member?.sessionId,s.team);
  return <section className="af-section af-team">
    <div className="af-rowHead"><h3>{s.team?'团队成员':'顺序执行'}</h3>
      <Button kind="ghost blue" onClick={()=>open()}>{s.team?'查看团队':'打开主会话'} ↗</Button></div>
    <button type="button" onClick={()=>open()}>
      <span className="af-avatar lead"><Icon name="plan"/></span>
      <span><b>主会话</b> · {pretty(s.models.planner)}
        <small>{run.steps.some(t=>t.status==='REVIEW')?'测试与审查中':'规划、审查与异常决策'}</small></span>
      <Icon name="right"/>
    </button>
    {run.members.map((m,i)=><button type="button" key={m.name} disabled={!m.sessionId} onClick={()=>open(m)}>
      <span className={'af-avatar '+(m.step!=null?'working':'')}>{i+1}</span>
      <span><b>开发成员 {i+1}</b> · {pretty(s.models.builder)}
        <small>{m.step==null?'空闲':s.draft.steps[m.step].title+' · '+taskStates[run.steps[m.step].status]}</small></span>
      <Icon name="right"/>
    </button>)}
  </section>;
}

function Timeline({s,state,done}) {
  const [opened,expand]=useState({});
  return <ol className="af-timeline">{s.draft.steps.map((step,i)=>{
    const task=s.run?.steps[i], active=task ? ['RUNNING','REVIEW','BLOCKED','DISPATCHING'].includes(task.status) : false;
    const deps=(step.dependsOn||[]).map(id=>s.draft.steps.findIndex(st=>st.id===id)).filter(n=>n>=0&&!s.run?.steps[n]?.accepted);
    const changed=s.previous && JSON.stringify(s.previous.steps[i])!==JSON.stringify(step);
    const visible=opened[i]??(active && (task.status==='BLOCKED'||i===done));
    return <li className={task?.accepted?'passed':active?'current':''} key={i}>
      <button type="button" className="af-step" aria-expanded={visible} onClick={()=>expand({...opened,[i]:!visible})}>
        <span className="af-dot">{task?.accepted?<Icon name="tick" size={14}/>:i+1}</span>
        <span className="af-title">{step.title}{changed && state==='draft' && <em>已调整</em>}
          {active && !visible && <small>{task.member?.replace('dev-','成员 ')} · {taskStates[task.status]}</small>}
          {!active && deps.length>0 && <small>{state==='draft'?'依赖':'等待'}步骤 {deps.map(n=>n+1).join('、')}</small>}
          {state==='draft' && s.team && s.maxParallelMembers>1 && s.draft.steps.some(st=>st!==step && JSON.stringify(st.dependsOn)===JSON.stringify(step.dependsOn)) && <em>可并行</em>}
        </span><Icon name={visible?'down':'right'} size={15}/>
      </button>
      {visible && <div className="af-stepBody">
        {!!task && <strong>{task.accepted?'已验收':activity(s.run,i)||taskStates[task.status]||'待执行'}{active && task.status==='RUNNING'?' · '+pretty(s.models.builder):''}</strong>}
        <p>{step.deliverable}</p><div><b>验收</b>　{step.acceptance}</div>
        <div className="af-files">{step.files.map(name=><span key={name}><Icon name="file" size={14}/>{name}</span>)}</div>
        <details><summary>验收测试</summary><pre>{step.test}</pre></details>
        {task?.reason && !task.accepted && <p>{task.reason}</p>}
      </div>}
    </li>;
  })}</ol>;
}
const events={
  PLAN_REUSE_DIRECTIVE:'已读取确认的计划', REPAIR_DIRECTIVE:'已安排修复',
  FILE_ARTIFACT:'已收集代码变更', ROLE_RESULT_SET:'已记录执行结果', TEST_REPORT:'已收到测试报告', REVIEW_REPORT:'主会话审查'
};
const roleNames={planner:'规划',pm:'任务协调',builder:'开发',reviewer:'审查'};
function Activity({records}) {
  if (!records?.length) return null;
  return <details><summary>开发动态与测试记录</summary>
    <ol className="af-log">{records.map(({step,at,kind,passed,detail},i)=>
      <li key={at+kind+i}>
        <time dateTime={at} title={new Date(at).toLocaleString()}>{new Date(at).toLocaleTimeString('zh-CN',{hour12:false})}</time>
        <div>{step?'第 '+step+' 步':'集成验证'} · {passed==null?events[kind]:<strong className={passed?'success':'failed'}>{kind==='REVIEW_REPORT'?(passed?'审查通过':'需要调整'):(passed?'测试通过':'测试未通过')}</strong>}
          {detail && <details><summary>{kind==='REVIEW_REPORT'?'审查意见':'测试输出'}</summary><pre>{detail}</pre></details>}
        </div>
      </li>)}
    </ol>
  </details>;
}
function problemText(message) {
  if (!message) return '执行进程已退出，可从已保存的进度继续。';
  if (message.startsWith('No progress on ')) return '相同问题重复出现，代码没有变化。可授权再修复一次，或停止后调整计划。';
  if (message.startsWith('Continuation stalled on ')) return '模型多次达到输出上限，仍无新成果。请停止后将该步骤拆小。';
  if (message.startsWith('Provider credential ')) return '缺少模型密钥，请设置 '+message.split(' ')[2]+' 并重启 DSH 后继续执行。';
  return message;
}
function Overview({flow,d,s}) {
  const {state,done,total,label}=progress(s);
  const run=s.run;
  const [tab,setTab]=useState('开发步骤');
  const pending=run?.steps.filter(t=>t?.status==='PENDING').length;
  const executing=run?.steps.filter(t=>['RUNNING','REVIEW','DISPATCHING'].includes(t?.status)).length;
  const actionProps=(key,args)=>({disabled:!!d.busy,onClick:()=>flow.action(key,args)});
  const action=run?.actions.find(a=>a.options.some(o=>o.option==='AUTHORIZE_REPAIR'));
  return <>
    <div className="af-scroll">
      <div className="af-rowHead"><h2>{s.draft.title}</h2><span className={'af-state '+state}>{label}</span></div>
      <p>{s.goal}</p>
      {run && <div className="af-progress">
        <div><strong>已验收 {done} / {total} 步</strong><span>{done===total?label:'进行中 '+executing+'　等待 '+pending}</span></div>
        <progress value={done} max={total} aria-label="已验收步骤"/>
      </div>}
      {(state==='blocked'||state==='interrupted'||run?.unknown>0)&&<Alert>
        <b>{run.unknown?'有请求的结果尚未确定':'需要你处理'}</b>
        <p>{problemText(action?.problem || run.actions[0]?.problem || run.reason)}</p>
        {run.unknown>0?<span>请先核对服务商记录，避免重复执行。</span>:action && <Button {...actionProps('repair',{requestId:action.requestId})}>再尝试一次修复</Button>}
      </Alert>}
      {state==='waiting' && <p>下次开始时间 {new Date(run.next).toLocaleString()}</p>}
      <Roster s={s} flow={flow}/>
      {state==='draft' && <><h3>技术方案</h3><p>{s.draft.approach}</p>{s.draft.assumptions.map(a=><p key={a}>{a}</p>)}</>}
      <div className="af-section">
        {run?<div className="af-switch">{['开发步骤','活动记录','文件变更'].map(t=>
          <button type="button" key={t} aria-pressed={t===tab} onClick={()=>{setTab(t);if(t==='文件变更'&&state!=='applied')flow.action('diff');}}>{t}</button>)}</div>:
          <div className="af-rowHead"><h3>开发步骤</h3><small>{total} 步 · {s.team?'最多 '+s.maxParallelMembers+' 人并行':'顺序执行'}</small></div>}
        {tab==='开发步骤'?<Timeline key={s.id} s={s} state={state} done={done}/>:
          tab==='活动记录'?run?.activity?.length?<Activity records={run.activity}/>:<p>执行后会在这里显示测试和审查结果。</p>:
          <>{state==='applied'?<p>已应用到 {d.workspace}</p>:<>
            <Button kind="ghost blue" icon="code" {...actionProps('diff')}>刷新变更</Button>
            <pre>{d.busy==='diff'?'读取中…':d.diff || '当前还没有已验收的代码变更'}</pre></>}
            <div className="af-files">{[...new Set(s.draft.steps.flatMap(t=>t.files))].map(f=><span key={f}><Icon name="file"/>{f}</span>)}</div></>}
      </div>
      <div className="af-section">
        <details open={state==='ready'||state==='applied'}><summary>运行说明</summary><p>{s.draft.instructions}</p>{run && <p className="af-path">{state==='applied'?d.workspace:run.location}</p>}</details>

        <details><summary>模型与执行详情</summary>
          <p>规划及审查　{pretty(s.models.planner)}<br/>开发　{pretty(s.models.builder)}</p>
          {run && <><p>本轮自动修复 {run.repairs??'—'} 次</p>{run.usage.map((r,i)=><p key={i}>{roleNames[r.role]||r.role||'未归属'} · 输入 {r.input??'—'} / 输出 {r.output??'—'} tokens</p>)}</>}
        </details>

      </div>
      {state==='draft' && <>
        <p>确认后，DSH 会在项目副本中开发，并以本机账户执行各步测试。验收后再将文件写回原项目。</p>
        <Button kind="ghost" {...actionProps('reset')}>放弃草稿，换个目标</Button>
      </>}
    </div>
    <footer>
      {state==='draft'?<>
        <Button onClick={()=>flow.set({editing:true})}>调整计划</Button>
        <Button kind="primary" {...actionProps('approve')}>确认并开始开发<Icon name="arrow"/></Button>
      </>:state==='ready'?<>
        <Button onClick={()=>flow.set({editing:true})}>继续改进</Button><Button kind="primary" {...actionProps('apply')}>验收并应用</Button>
      </>:state==='applied'?<Button kind="primary" icon="plus" {...actionProps('reset')}>新建任务</Button>
      :d.confirmStop?<><Button onClick={()=>flow.set({confirmStop:false})}>取消</Button><Button kind="danger" {...actionProps('stop')}>确认停止</Button></>
      :<>
        {run?.running && <Button icon="stop" kind="ghost" onClick={()=>flow.set({confirmStop:true})}>停止</Button>}
        {!run?.running && !run?.unknown && <Button onClick={()=>flow.set({editing:true})}>重新规划</Button>}
        {['running','waiting'].includes(state) && <Button icon="pause" {...actionProps('pause')}>暂停任务</Button>}
        {['paused','interrupted'].includes(state) && !run?.unknown && <Button kind="primary" icon="play" {...actionProps('resume')}>继续执行</Button>}
        {['starting','pausing','stopping'].includes(state) && <span>{label}…</span>}
      </>}
    </footer>
  </>;
}
function Panel({getFlow}) {
  const [flow,d]=useFlow(getFlow), s=d.session;
  useEffect(()=>{void flow.refresh(true);},[flow]);
  const loading=['plan','approve'].includes(d.busy)||['planning','starting'].includes(s?.phase);
  if(d.origin) return <div className="af af-panel"><header><Icon name="flow"/><strong>AgentFlow</strong></header>
    <div className="af-scroll"><p>这是任务的独立工作会话。</p>
      <Button kind="primary" icon="back" onClick={()=>flow.navigate('origin',d.origin)}>回到任务面板</Button></div></div>;
  return <div className="af af-panel">
    <header><Icon name="flow" size={18}/><strong>AgentFlow</strong>
      <Button icon="settings" kind="ghost" aria-label="DSH 模型设置" disabled={!d.settings||!!d.busy} onClick={()=>flow.navigate('models')}/>
    </header>
    {(d.error||d.disconnected)&&<Alert>{d.error || d.disconnected} <Button kind="ghost" onClick={()=>{flow.set({error:''});flow.refresh(true);}}>刷新</Button></Alert>}
    {!d.settings?<div className="af-scroll">正在读取工作区…</div>

    :loading?<div className="af-scroll" role="status"><div className="af-loader"/><h2>{d.busy==='approve' || s?.phase==='starting'?'准备开发环境':s?.progress||'分析当前项目'}</h2><p>{s?.goal||d.goal}</p></div>
    :(!s?.draft||s.phase==='error'||d.editing)?<Goal flow={flow} d={d}/>:<Overview flow={flow} d={d} s={s}/>}
  </div>;
}
export const inject=['slots','sidebarRight','sidebarRightTabs','uiWorkspace','layout'];
export function apply(ctx) {
  const style=document.createElement('style');
  style.textContent=styles;
  document.head.appendChild(style);
  const flows=new Map(), id='agentflow-orchestrator', kind='agentflow';
  ctx.effect(()=>()=>{style.remove();flows.clear();}, 'AgentFlow styles');
  const owners=new Map();
  const slotProps=sessionId=>{
    if(!flows.has(sessionId)) flows.set(sessionId,createFlow(sessionId,async command=>{
      const response=await fetch('api/agentflow.desktop',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId,...command})});
      const body=await response.json();
      if(!response.ok) throw Error(body.error||'无法连接 AgentFlow');
      if(body.session?.leadSessionId) {
        owners.set(body.session.leadSessionId,sessionId);
        for(const m of body.session.run?.members||[]) if(m.sessionId) owners.set(m.sessionId,sessionId);
      }
      return body;
    },()=>ctx.sidebarRight.openTab(kind),(target,parentSessionId,childSessionId,team)=>{
      if(target==='origin') {
        ctx.uiWorkspace.openSession(parentSessionId);
        flows.get(parentSessionId)?.enter();
        return;
      }
      if(target==='session') {
        const dest=childSessionId||parentSessionId;
        owners.set(dest,sessionId);
        localStorage.setItem('agentflow:origin:'+dest,sessionId);
        ctx.uiWorkspace.openSession(childSessionId && team
          ?{parentSessionId,childSessionId,mode:'continuable'}:dest);
        return;
      }
      if(target==='plugins') {
        const manager=ctx.get('pluginNavigation');
        return manager?manager.openBundle('@deepseek-ai/dsh-experimental-agent-team-profile'):ctx.layout.selectPanel('plugins');
      }
      const shell=ctx.slots.entries('sidebar.settings')[0]?.options.store?.create();
      if(shell?.actions.openSection) shell.actions.openSection('models');
      else flows.get(sessionId).set({error:'请在 DSH 的「设置 → 模型」管理连接，然后刷新目录。'});
    }));
    const flow=flows.get(sessionId);
    const origin=owners.get(sessionId)||localStorage.getItem('agentflow:origin:'+sessionId);
    if(origin && !flow.get().origin) flow.set({origin});
    return { getFlow:()=>flow };
  };
  ctx.effect(()=>ctx.sidebarRightTabs.register({id,kind,title:()=> 'AgentFlow',
    guide:[{id:kind,order:23,title:()=> 'AgentFlow',description:()=> '拆解目标，逐步完成开发'}]}),'AgentFlow tab');
  for(const [name,component] of [['conversation.input.left',Mode],['conversation.input.dock',Dock],['sidebar.right.pane.tab',Panel]]) {
    ctx.slots.inject(name,()=>ctx.slots.register({name,...(component===Panel?{key:id}:{id,order:15}),inject:slotProps},component));
  }
}
export { Mode, Dock, Panel, styles };
