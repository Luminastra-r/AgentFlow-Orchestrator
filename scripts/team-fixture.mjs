import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump } from 'js-yaml';

export async function teamFixture(home) {
  const steps=['add','subtract','average','total'].map((title,i)=>({
    id:'step-'+(i+1),title:['收入录入','支出录入','分类统计','计算收支结余'][i],
    dependsOn:i===3?['step-1','step-2']:[],files:['src/'+title+'.mjs'],
    deliverable:'导出数字 '+i, acceptance:'返回 '+i,
    test:"import assert from 'node:assert/strict';import {v} from '../src/"+title+".mjs';assert.equal(v,"+i+");"
  }));
  const plan={title:'本地记账应用',approach:'ES 模块',instructions:'node --test',steps};
  const calls=[];
  let simultaneous=0,max=0;
  const server=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    if(!raw){res.writeHead(404);res.end();return;}
    const {model,messages,tools}=JSON.parse(raw);
    const prompts=messages.filter(m=>m.role==='user').map(m=>JSON.stringify(m.content).replaceAll('\\',''));
    const input=prompts.findLast(p=>p.includes('stepId') || p.includes('主会话审查员'))||prompts.at(-1)||'';
    if(process.env.FIXTURE_DEBUG)console.log('prompts',prompts.slice(-3).map(t=>t.slice(0,135)));
    const title=prompts.some(p=>p.includes('Generate the session title'));
    const step=title?undefined:input.match(/"stepId":"step-(\d)"/)?.[1];
    const notice=prompts.findLast(p=>p.includes('Background subagent ')||p.includes('主会话审查员')||p.includes('stepId'))?.includes('Background subagent ');
    const review=!notice && input.includes('主会话审查员');
    const after=messages.at(-1).role==='tool';
    const denied=after && JSON.stringify(messages.at(-1).content).includes('AgentFlow 仅允许');
    const i=Number(step)-1;
    const content=title?'本地记账应用':step?'已提交开发结果':notice?'收到成员报告':review?JSON.stringify({decision:'pass',detail:'验证通过'}):JSON.stringify(plan);
    const tool=!!step&&(!after || denied);
    const probe=step==='1' && !after && !calls.some(c=>c.probe);
    calls.push({model,step,review,tool,probe,denied,title});
    console.log('Local fixture',model,title?'title':step|| (notice?'notice':review?'review':'plan'),tool?'write':'text',denied?'denied':'');
    if(tool) {
      simultaneous++;max=Math.max(max,simultaneous);
      await new Promise(r=>setTimeout(r,1400));
      simultaneous--;
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:12345,model,
      choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:100,completion_tokens:50,total_tokens:150}}:{})})+'\n\n');
    send({role:'assistant'});
    if(tool) {
      const name=tools?.some(t=>t.function.name==='write')?'write':'apply_patch';
      const args=name==='write'?{file_path:probe?'unexpected.mjs':steps[i].files[0],content:'export const v='+i+';\n'}:
        {input:'*** Begin Patch\n*** Add File: '+steps[i].files[0]+'\n+export const v='+i+';\n*** End Patch'};
      send({tool_calls:[{index:0,id:'call_'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    } else send({content});
    send({},tool?'tool_calls':'stop');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const dir=join(home,'documents');
  mkdirSync(dir,{recursive:true});
  const overlay=join(home,'fixture.yml');
  const route=(displayName,id,name)=>({displayName,apiKeyEnv:'AGENTFLOW_FIXTURE_KEY',api:'openai-completions',
    baseURL:'http://127.0.0.1:'+server.address().port+'/v1',
    models:[{id,name,contextWindow:65536,maxTokens:12000,input:['text'],reasoningEfforts:false}],
    retryPolicy:{mode:'normal',maxRetries:0},compat:{maxTokensField:'max_tokens',supportsStore:false}});
  writeFileSync(overlay,dump([
    {id:'workspace-controller',config:{documentsDirectory:dir}},
    {id:'llm-pi-ai',config:{providers:{fixturelead:route('测试规划','fixture-pro','Fixture Pro'),
      fixturedev:route('测试开发','deepseek-flash','DeepSeek-V4.1-Flash')}}}
  ]));
  return {overlay,calls,dir,max:()=>max,close:()=>server.close()};
}
