import type { WakeSignal } from '../../ports/event-store.js';
import { EventWorker } from '../events/worker.js';
import type { RuntimeHealthMonitor } from './health-monitor.js';

/** Asynchronous probe worker composed around the existing durable EventWorker, not a second Timer scheduler. */
export class RuntimeMonitorWorker {
  private readonly worker:EventWorker;private unsubscribe:(()=>void)|undefined;private pending=false;private active=false;private recoverySubscription:(()=>void)|undefined;lastError:string|null=null;
  constructor(readonly monitor:RuntimeHealthMonitor,id:string,readonly signal:WakeSignal){this.worker=new EventWorker(monitor.engine,id,signal);}
  start(){this.recoverySubscription=this.monitor.engine.addRecoveryHook(()=>this.monitor.recover());this.monitor.recover();this.active=true;this.unsubscribe=this.signal.subscribe(()=>this.wake());try{this.worker.start();this.wake();}catch(e){this.stop();throw e;}}
  private wake(){if(!this.active||this.pending)return;this.pending=true;setImmediate(()=>{void this.pump();});}
  private async pump(){try{while(this.active&&await this.monitor.runPending()){} }catch{this.lastError='HEALTH_JOB_INTERRUPTED';}finally{this.pending=false;}}
  stop(){this.active=false;this.unsubscribe?.();this.recoverySubscription?.();this.worker.stop();}
  get eventWorker(){return this.worker;}
  get stopped(){return this.worker.stopped;}
}
