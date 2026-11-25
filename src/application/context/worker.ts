import type { WakeSignal } from '../../ports/event-store.js';
import type { EventWorker } from '../events/worker.js';
import type { HandoffDeliveryService } from './delivery.js';
import { ensure } from '../../domain/errors.js';

/** Runs approved Handoff work after commit, using the host's existing EventWorker. */
export class HandoffWorker {
  private active=false;
  private running=false;
  private dirty=false;
  private unsubscribe:(()=>void)|undefined;
  private pending:ReturnType<typeof setImmediate>|undefined;
  lastError:string|null=null;
  constructor(readonly worker:EventWorker,readonly delivery:HandoffDeliveryService,readonly signal:WakeSignal){}
  start(){
    ensure(!this.active,'WORKER_RUNNING','Handoff worker already started');
    this.active=true;this.unsubscribe=this.signal.subscribe(()=>this.wake());
    try{this.worker.start();this.wake();}catch(error){this.cleanup();throw error;}
    void this.worker.stopped.then(()=>this.cleanup());
  }
  wake(){
    if(!this.active)return;this.dirty=true;
    if(this.running||this.pending)return;
    this.pending=setImmediate(()=>{this.pending=undefined;void this.pump();});
  }
  private async pump(){
    if(!this.active||this.running)return;
    this.running=true;this.dirty=false;
    try{await this.delivery.invocations.resumePending();await this.delivery.pump();}
    catch{this.lastError='Handoff processing interrupted; durable operations retained for recovery';}
    finally{this.running=false;if(this.dirty)this.wake();}
  }
  private cleanup(){this.active=false;this.unsubscribe?.();this.unsubscribe=undefined;if(this.pending)clearImmediate(this.pending);this.pending=undefined;}
  stop(){this.cleanup();this.worker.stop();}
}
