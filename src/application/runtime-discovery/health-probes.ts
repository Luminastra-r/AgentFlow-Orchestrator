import type { AgentAdapter } from '../../ports/agent-adapter.js';
import type { ModelGateway } from '../model-gateway.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import type { BudgetService } from '../execution/budget.js';
import type { ManagedProcessDiscovery } from '../../infrastructure/runtime-discovery/processes.js';
import type { HealthProbe,HealthStatus } from './health-monitor.js';

export function gatewayHealthProbe(gateway:ModelGateway):HealthProbe{return {component_id:'gateway',check_type:'GATEWAY',probe:async()=>gateway.providers.length&&gateway.registry.profiles.length?'HEALTHY':'UNAVAILABLE'};}
export function adapterHealthProbe(adapter:AgentAdapter):HealthProbe{return {component_id:adapter.id,check_type:'ADAPTER',probe:async signal=>adapter.probeHealth?adapter.probeHealth(signal):'UNKNOWN'};}
export function sessionHealthProbe(adapter:AgentAdapter,sessionId:string):HealthProbe{return {component_id:`session/${sessionId}`,check_type:'SESSION',probe:async signal=>{
  if(!adapter.probeSession)return 'UNKNOWN';const result=await adapter.probeSession(sessionId,signal);if(result.source!=='REMOTE_QUERY')return 'UNKNOWN';return result.status==='OPEN'?'HEALTHY':result.status==='CLOSED'?'UNAVAILABLE':'UNKNOWN';
}};}
export function processHealthProbe(discovery:ManagedProcessDiscovery,pid:number):HealthProbe{return {component_id:`process/${pid}`,check_type:'PROCESS',probe:async()=>{const p=await discovery.inspectAuthorized(pid);return p.status==='ALIVE'?'HEALTHY':p.status==='EXITED'?'UNAVAILABLE':'UNKNOWN';}};}
export function budgetHealthProbe(budget:BudgetService):HealthProbe{return {component_id:'budget',check_type:'BUDGET',probe:async()=>budget.unresolved().length?'DEGRADED':'HEALTHY'};}
export function assessmentHealthProbe(security:RuntimeSecurity,projectId:string):HealthProbe{return {component_id:'assessment',check_type:'ASSESSMENT',probe:async()=>{const result=security.check(projectId,'HEALTH');return result.status==='EXPIRED'?'EXPIRED':result.allowed&&result.status==='PASS'?'HEALTHY':result.status==='UNKNOWN'?'UNKNOWN':'DEGRADED' as HealthStatus;}};}
