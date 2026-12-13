import { randomUUID } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { admitPatch } from '../dist/src/domain/agents/patch-admission.js';
import { regular } from '../dist/src/desktop/goal.js';

const selection = spec => ({provider:spec.providerId, model:spec.model});
const text = value => [{type:'text', text:value}];
const actual = a => a.session.requestHeader()?.config;
function select(a,spec) {
  a.model.select(selection(spec)); // Session-local. sessionController.selectModel also changes the global default.
}
function assertModel(a,spec) {
  const used=actual(a);
  if (used && (used.provider!==spec.providerId || used.model!==spec.model))
    throw Error('DSH 实际调用的模型与选择不符，请检查会话模型。');
}
async function result(a,start,spec,requestId) {
  await a.whenIdle();
  assertModel(a,spec);
  let events=a.session.snapshotEvents(start);
  // DSH can insert member completion notices into the lead's review turn.
  // Only collect replies to the queued request, never a later acknowledgement.
  if (requestId) {
    const first=events.findIndex(e=>e.type==='user/message' && e.data.source?.rpcId===requestId);
    if (first<0) throw Error('DSH 未接收本次请求，请检查独立会话。');
    events=events.slice(first);
    let answered=false;
    const end=events.findIndex(e=>{
      if (e.type==='assistant/message') answered=true;
      return e.type==='turn/end' || (answered && e.type==='user/message' &&
        ['user','subagent-settled'].includes(e.data.source?.kind));
    });
    if (end>=0) events=events.slice(0,end+1);
  }
  const outputs=events.map(e=>a.session.deriveEventMessage(e)).filter(m=>m?.role==='assistant');
  const answer=outputs.at(-1)?.content.filter(b=>b.type==='text').map(b=>b.text).join('');
  if (!answer && !outputs.length) {
    const last=events.findLast(e=>e.data?.error || e.data?.failure);
    throw Error(last?.data.error?.message || last?.data.failure?.message || 'DSH 未返回结果，请检查模型连接或打开成员会话。');
  }
  return answer || '';
}

// One live runtime per plugin instance. The guard is inactive for ordinary DSH conversations.
export function nativeDsh(ctx) {
  const routes=new Map();
  const teams=()=>ctx.get('agentTeams');
  function binding(a) {
    if (!a) return;
    const direct=routes.get(a.id);
    if (direct) return direct;
    const root=routes.get(a.session.header.parentSession);
    if (!root) return;
    const member=teams()?.listMembers(ctx.agents.get(a.session.header.parentSession)).find(m=>m.id===a.id);
    if (!member) return;
    const value={run:root.run, name:member.name};
    routes.set(a.id,value);
    return value;
  }
  ctx.effect(()=>ctx.on('agent/created',({agent})=>{
    const route=binding(agent);
    if (route) {
      select(agent,route.run.models[route.name==='lead'?'planner':'builder']);
      const grant=route.run.grants.get(route.name);
      if (grant) {grant.agent=agent;grant.linked(agent.id);}
    }
  }),'AgentFlow member model');
  ctx.effect(()=>ctx.on('session/event',(session,event)=>{
    if(event.type!=='assistant/message'||!event.data.usage) return;
    const route=routes.get(session.id);
    if(route) route.run.meter(route.name,event.data.usage);
  }),'AgentFlow reported usage');
  ctx.effect(()=>ctx.tools.guard(call=>{
    const route=binding(call.agent);
    if (!route) return;
    const {run,name}=route;
    if (['read','grep','glob','ls','list_files','team_task_get','team_task_list','list_teammates'].includes(call.name)) return;
    const files=run.grants.get(name)?.files;
    const deny='AgentFlow 仅允许修改当前分配的文件，测试和调度由系统负责。';
    if (!files || !files.length) return deny;
    const args=call.arguments || {};
    if (call.name==='apply_patch') {
      const admitted=admitPatch({workspaceRoot:run.root,patch:args.input || '',allowedWritePaths:files,allowedCreatePaths:files});
      return admitted.ok ? undefined : admitted.reason;
    }
    if (!['edit','write'].includes(call.name) || typeof args.file_path!=='string') return deny;
    const path=relative(run.root,resolve(run.root,args.file_path)).replaceAll('\\','/');
    if (!files.includes(path)) return deny;
    try { regular(run.root,path); } catch { return deny; }
  }),'AgentFlow approved files');

  async function agent(id) {
    const live=ctx.agents.get(id);
    if (live) return live;
    const found=await ctx.sessionController.resolveAgent(id);
    if (!found.agent) throw Error('无法恢复 DSH 会话，请检查会话是否已删除。');
    return found.agent;
  }
  async function prompt(a,body,spec) {
    await a.whenIdle();
    select(a,spec);
    const start=a.session.seq,requestId=randomUUID();
    await ctx.sessionController.prompt({sessionId:a.id,requestId,mode:'queue',content:text(body)},new AbortController().signal);
    return result(a,start,spec,requestId);
  }
  async function open(run,name,id) {
    const key=id || randomUUID();
    routes.set(key,{run,name});
    if (!id) {
      const created=await ctx.sessionController.create({cwd:run.root,sessionId:key,agentPreset:'standard'});
      if (created.sessionId!==key) throw Error('DSH 未能创建独立会话');
    }
    const a=await agent(key);
    select(a,run.models[name==='lead'?'planner':'builder']);
    return a;
  }
  return {
    async catalog() {
      const {groups,failures}=await ctx.sessionController.modelCatalog();
      return {groups,failures,teams:!!teams()};
    },
    async connect(root,models,leadId,members,meter) {
      const run={root,models,grants:new Map(),meter};
      const lead=await open(run,'lead',leadId);
      const board=teams();
      for (const m of members) if (m.sessionId) routes.set(m.sessionId,{run,name:m.name});
      function task(id) { return board.getTask(lead,id); }
      async function change(id,action,owner) {
        const row=task(id);
        if ((action==='complete' && row.status==='completed') ||
            (action==='reassign' && row.ownerName===owner && row.status==='in_progress')) return;
        await board.updateTask(lead,{taskId:id,expectedRevision:row.revision,action,...(owner?{owner}:{})});
      }
      return {
        leadId:lead.id,
        async title(name) {
          const title='AgentFlow · '+name.replace(/\s+/g,' ').slice(0,56);
          try { await ctx.sessionController.rename({sessionId:lead.id,title}); }
          catch { /* The title service is optional in custom DSH profiles. */ }
        },
        ask:body=>prompt(lead,body,models.planner),
        async createTask(key,step,blockedBy) {
          const marker='[AgentFlow '+key+']';
          const existing=board.listTasks(lead).find(t=>t.description.startsWith(marker));
          return existing?.id || (await board.createTask(lead,{subject:step.title,description:marker+' '+step.deliverable,
            blockedBy,writeScopes:step.files})).id;
        },
        complete:id=>change(id,'complete'),
        async build(member,taskId,files,body,linked,signal) {
          const {name}=member;
          const grant={files,linked};
          run.grants.set(name,grant);
          try {
            signal.throwIfAborted();
            if (!taskId) {
              const a=await open(run,name,member.sessionId);
              if(!member.sessionId) {
                try { await ctx.sessionController.rename({sessionId:a.id,title:'AgentFlow · 开发成员 '+name}); }
                catch { /* Session titles may be disabled. */ }
              }
              linked(a.id);
              signal.throwIfAborted();
              return await prompt(a,body,models.builder);
            }
            const known=board.listMembers(lead).find(m=>m.name===name);
            const previous=known && ctx.agents.get(known.id);
            const start=previous?.session.seq;
            let id;
            if (!known) {
              const created=await board.spawnTeammate(lead,{name,description:'AgentFlow 开发成员 '+name,
                prompt:text(body),context:'fresh',provider:'spawn',signal});
              id=created.member.id;
              linked(id);
              await change(taskId,'reassign',name);
            } else {
              if (known.status==='failed') throw Error('队员创建失败，请查看团队会话。');
              if (known.status==='running') throw Error('队员仍在执行上一次请求，请等待后继续。');
              id=known.id;
              linked(id);
              await change(taskId,'reassign',name);
              await board.sendMessage(lead,{target:name,content:text(body),signal});
            }
            const child=ctx.agents.get(id)??grant.agent;
            if (!child) throw Error('未找到 DSH 开发成员会话');
            signal.throwIfAborted();
            return await result(child,start ?? child.session.firstLiveSeq,models.builder);
          } finally { run.grants.delete(name); }
        },
        stop() {
          run.grants.clear();
          for (const [id,b] of routes) if (run===b.run) ctx.agents.get(id)?.cancel({kind:'user'});
        }
      };
    }
  };
}
