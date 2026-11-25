import { markHealthControlConsumer } from './health-control-authority.js';
import type { EventConsumer } from '../events/consumer.js';
import { defaultRetry } from '../../domain/event/engine.js';

/** Pause control state only. Never asserts quiescence, terminates processes or releases reservations. */
export function runtimeSecurityConsumer(isBlocked:(projectId:string)=>boolean):EventConsumer {
  return markHealthControlConsumer({spec:{name:'runtime-security-pause',version:'1',eventTypes:['SECURITY_ASSESSMENT_EXPIRED','SECURITY_GATE_BLOCKED'],ordered:true,retry:defaultRetry},
    handle(event,ctx){
      if(!isBlocked(event.projectId))return {outcome:'NOOP',detail:'Current security scope permits work'};
      const paused=ctx.core.pauseForRuntimeSecurity(event.projectId,ctx.key('pause'));
      return {outcome:paused.length?'APPLIED':'NOOP',detail:`${paused.length} tasks paused; external effects remain unresolved`};
    }});
}
