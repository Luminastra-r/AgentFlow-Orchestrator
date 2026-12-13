import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { DesktopSession } from '../dist/src/desktop/service.js';

import { NativeSession } from '../dist/src/desktop/native.js';
import { nativeDsh } from './native-dsh.js';

export const inject = ['connection','sessionQuery','sessionController','agents','tools'];

export function apply(ctx) {
  const sessions = new Map();
  const dsh=nativeDsh(ctx);
  ctx.effect(()=>()=>{for(const session of sessions.values()) session.shutdown?.();}, 'AgentFlow session cleanup');
  const home = process.env.AGENTFLOW_HOME || join(homedir(), '.agentflow', 'desktop');
  // The host resolves the session's directory. The browser never supplies a workspace path.
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/agentflow.desktop', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        if (!request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, { status: 415 });
        const { sessionId, ...command } = await request.json();
        if (!sessionId || typeof sessionId !== 'string') throw Error('请先选择工作目录');
        const lease = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' });
        const cwd = lease.header.cwd;
        lease[Symbol.dispose]();
        if (!cwd || !isAbsolute(cwd)) throw Error('请先选择工作目录');
        let session = sessions.get(sessionId);
        if (!session || session.workspace !== cwd) {
          const legacy=new DesktopSession(home, cwd, sessionId, async () => (await ctx.sessionController.modelCatalog()).groups);
          const saved=await legacy.request({action:'status'});
          session=saved.session?.run ? legacy : new NativeSession(home,cwd,sessionId,dsh);
          sessions.set(sessionId, session);
        }
        if (session instanceof DesktopSession && ['plan','reset'].includes(command.action)) {
          await session.request({action:'reset',id:command.id});
          session=new NativeSession(home,cwd,sessionId,dsh);
          sessions.set(sessionId,session);
          delete command.id;
          if(command.action==='reset') command.action='load';
        }
        return Response.json(await session.request(command), { headers: { 'cache-control': 'no-store' } });
      } catch (e) {
        return Response.json({ error: e.message || 'AgentFlow 操作失败' }, { status: 400 });
      }
    }
  }), 'AgentFlow desktop session');
}
