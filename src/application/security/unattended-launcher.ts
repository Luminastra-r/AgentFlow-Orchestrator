import { ensure } from '../../domain/errors.js';
import type { Core } from '../core.js';
import type { EventWorker } from '../events/worker.js';
import { UnattendedRuntimeAuthority } from './unattended.js';
export class UnattendedLauncher {
  constructor(readonly authority:UnattendedRuntimeAuthority,readonly core:Core,readonly worker:EventWorker){}
  start(input:unknown,versionId:string,previousVersionId:string|null,key:string){
    const context=this.authority.preflight(input),version=this.core.getVersion(versionId),plan=this.core.getPlan(version.planId);ensure(plan.projectId===context.project_id,'UNATTENDED_PROJECT_MISMATCH','Plan and contract project must match');
    this.authority.approve(input);this.core.activateVersion(versionId,previousVersionId,key);this.worker.start();return {run_id:plan.runId,project_id:context.project_id,execution_mode:'UNATTENDED',security_mode:context.contract!.security_mode};
  }
}
