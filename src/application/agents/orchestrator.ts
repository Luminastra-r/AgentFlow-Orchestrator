import { requireRoleSendGuard } from '../roles/send-authority.js';
import { z } from 'zod';
import { Id, DomainEventSchema } from '../../domain/models.js';
import { SessionSchema, DispatchSchema, ObservationSchema, AgentReceiptSchema, AgentResultSchema, CancellationSchema, type AgentSession, type AgentDispatch, type AgentObservation } from '../../domain/agents/models.js';
import { ensure } from '../../domain/errors.js';
import type { AgentStore, AgentTransaction } from '../../ports/agent-store.js';
import type { WorkspaceAccess, IsolationAuthority, AgentSessionScope } from '../../ports/agent-adapter.js';
import type { OperationAdapter, OperationRequest } from '../../ports/operation-adapter.js';
import type { Usage } from '../../domain/execution/models.js';
import { ExecutionKernel } from '../execution/kernel.js';
import { EvidenceService, redactEvidenceData } from '../execution/evidence.js';
import { AttemptService } from '../execution/attempts.js';
import { BudgetService } from '../execution/budget.js';
import { OperationService } from '../execution/operations.js';
import { ExecutionGate } from '../execution/gate.js';
import { Core } from '../core.js';
import type { AgentRegistry } from './registry.js';
import { AgentWorkspaceWriterFence, parseAgentWriterOwner, type AgentWriterLease } from './writer-fence.js';
import type { DshLiveDispatchGuard } from './live-guard.js';
import type { DshPermissionDecision } from '../../domain/agents/live-execution.js';
import type { PermissionObservationContext } from '../../infrastructure/adapters/deepseek-harness/adapter.js';

/** True only when a declared file URI ends with the approved relative output path. */
function declaresPath(uri: string, relativePath: string): boolean {
    try {
        const url = new URL(uri);
        if (url.protocol !== 'file:') return false;
        const path = decodeURIComponent(url.pathname).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        return path === relativePath.toLowerCase() || path.endsWith(`/${relativePath.toLowerCase()}`);
    } catch { return false; }
}
export class AgentOrchestrator {
    readonly operations: OperationService;
    private readonly subscriptions = new Map<string, () => void>();
    private readonly sendGuards = new Map<string, () => void>();
    private readonly closing = new Map<string, Promise<AgentSession>>();
    private readonly writerLeases = new Map<string, AgentWriterLease>();
    private readonly permissionObserved = new Set<string>();
    private workspaceWriterFence?: AgentWorkspaceWriterFence;
    private keepOpenAfterSuccess = false;
    /** Task continuation reuses one trusted Session for all Builder invocations
     * of an Attempt; the driver closes it when the Task is accepted or blocked. */
    enableSessionReuse(): void { this.keepOpenAfterSuccess = true; }
    /** True only for Hosts that explicitly opted into one Session per Attempt. */
    sessionReuseEnabled(): boolean { return this.keepOpenAfterSuccess; }
    constructor(readonly store: AgentStore, readonly registry: AgentRegistry, readonly kernel: ExecutionKernel, readonly evidence: EvidenceService, readonly attempts: AttemptService, readonly budget: BudgetService, readonly gate: ExecutionGate, readonly workspaces: WorkspaceAccess, readonly isolation: IsolationAuthority, readonly live?: DshLiveDispatchGuard) {
        const bridge: OperationAdapter = { id: 'agent-operation-bridge', provider: this.operationProvider, capabilities: { idempotentSubmit: false, query: true }, submit: r => this.transport(r), query: r => {
                const cancellation = this.store.atomic(tx => tx.agentList('agent_cancellations').find(c => c.operationId === r.operationId));
                const d = cancellation ? this.getDispatch(cancellation.dispatchId) : this.store.atomic(tx => tx.agentList('agent_dispatches').find(d => d.binding.operationId === r.operationId));
                if (cancellation) {
                    if (d?.result?.status === 'CANCELLED')
                        return { outcome: 'CONFIRMED_SUCCEEDED', externalOperationId: null, usage: null, detail: 'Late cancelled response to original prompt confirms cancellation' };
                    if (d?.result && d.result.status !== 'UNKNOWN')
                        return { outcome: 'CONFIRMED_FAILED', externalOperationId: null, usage: null, detail: 'Prompt settled without cancelled stop reason' };
                    return { outcome: 'MANUAL_REVIEW_REQUIRED', externalOperationId: null, usage: null, detail: 'No cancellation ACK or independent cancellation query; retain uncertainty and request manual review' };
                }
                if (!d?.result || d.result.status === 'UNKNOWN')
                    return { outcome: 'STILL_UNKNOWN', externalOperationId: null, usage: null, detail: 'No correlated ACP terminal response; independent remote query unavailable' };
                return { outcome: d.result.status === 'FAILED' ? 'CONFIRMED_FAILED' : 'CONFIRMED_SUCCEEDED', externalOperationId: null, usage: null, detail: 'Correlated prompt response retained locally; this does not query a remote task or billing API' };
            }, cancel: () => ({ isolated: false, detail: 'Use persisted Agent cancellation/isolation workflow; no process-kill shortcut' }) };
        this.operations = new OperationService(kernel, evidence, budget, [bridge]);
    }
    get operationProvider() { return this.live?.provider ?? 'dsh-agent'; }
    /** Host wiring: one fence database for managed writers and formal acceptance.
     * Binding also re-checks any hold left by a crashed composition before use. */
    bindWorkspaceFence(fence: AgentWorkspaceWriterFence): void {
        ensure(!this.workspaceWriterFence, 'WRITER_FENCE_BOUND', 'Writer fence is already bound');
        ensure(this.store.databaseBinding?.() === fence.database, 'WRITER_FENCE_DATABASE', 'Writer fence must share the Agent store database');
        this.workspaceWriterFence = fence;
        this.recoverWriterFences();
    }
    get writerFence(): AgentWorkspaceWriterFence | undefined { return this.workspaceWriterFence; }
    private writerBinding(a: { projectId: string; taskId: string; id: string; executionGeneration: number }, s: AgentSession, operationId: string, workspaceRoot: string) {
        return { projectId: a.projectId, taskId: a.taskId, attemptId: a.id, executionGeneration: a.executionGeneration, operationId, sessionId: s.id, workspaceRoot };
    }
    private assertCurrentAttempt(attemptId: string): void {
        this.kernel.store.atomic(tx => this.kernel.assertActive(tx, tx.get('task_attempts', attemptId)));
    }
    /** A hold is taken after the operation is durable but before any external send. */
    private acquireWriterLease(a: { projectId: string; taskId: string; id: string; executionGeneration: number }, s: AgentSession, operationId: string, attach: boolean): void {
        const fence = this.workspaceWriterFence;
        if (!fence) return;
        const root = this.workspaces.authorize(a.projectId, s.workspaceAlias), binding = this.writerBinding(a, s, operationId, root);
        const lease = attach ? fence.acquireOrAttach(binding) : fence.acquire(binding);
        this.writerLeases.set(operationId, lease);
    }
    private releaseWriterLease(operationId: string): void {
        const lease = this.writerLeases.get(operationId);
        if (!lease || !this.workspaceWriterFence) return;
        try { this.workspaceWriterFence.release(lease); this.writerLeases.delete(operationId); }
        catch { /* A changed generation or quarantine keeps the hold conservative. */ }
    }
    /** Continuation may release the settled prompt's hold; the next prompt in the
     * same Session re-acquires it before any external send. */
    releaseSettledWriterLease(operationId: string): boolean {
        const op = this.operations.get(operationId);
        if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(op.status)) return false;
        if (!this.writerLeases.has(operationId)) return false;
        this.releaseWriterLease(operationId);
        return true;
    }
    /** Release is permitted only for a closed session whose operation(s) are settled. */
    releaseWriterLeasesForSession(sessionId: string): number {
        const fence = this.workspaceWriterFence;
        if (!fence) return 0;
        let count = 0;
        for (const [operationId, lease] of [...this.writerLeases]) {
            if (lease.sessionId !== sessionId) continue;
            const facts = this.store.atomic(tx => {
                const op = tx.list('external_operations').find(o => o.id === operationId), s = tx.agentList('agent_sessions').find(x => x.id === sessionId);
                return { session: s?.status, operation: op?.status };
            });
            if (facts.session !== 'CLOSED' || !facts.operation || !['SUCCEEDED', 'FAILED'].includes(facts.operation)) continue;
            try { fence.release(lease); this.writerLeases.delete(operationId); count++; }
            catch { /* keep the durable hold */ }
        }
        return count;
    }
    /** Startup/restart recovery. Live in-process holds are never touched; a hold
     * whose operation is provably unsent is released, everything else is quarantined. */
    recoverWriterFences(): number {
        const fence = this.workspaceWriterFence;
        if (!fence) return 0;
        let count = 0;
        for (const row of fence.held()) {
            const owner = parseAgentWriterOwner(row.owner);
            if (!owner) continue;
            if (this.writerLeases.has(owner.operationId)) continue;
            const facts = this.store.atomic(tx => {
                const op = tx.list('external_operations').find(o => o.id === owner.operationId), s = tx.agentList('agent_sessions').find(x => x.id === owner.sessionId);
                return { found: !!op, status: op?.status, dispatchCount: op?.dispatchCount, session: s?.status };
            });
            try {
                if (!facts.found) fence.quarantineRow(row);
                else if (facts.status === 'PREPARED' && facts.dispatchCount === 0) fence.releaseRow(row);
                else if (['SUCCEEDED', 'FAILED'].includes(facts.status!) && facts.session === 'CLOSED') fence.releaseRow(row);
                else fence.quarantineRow(row);
                count++;
            } catch { /* leave the row as persisted */ }
        }
        return count;
    }
    private services(tx: AgentTransaction) { const kernel = new ExecutionKernel({ atomic: fn => fn(tx) }, this.kernel.runtime), evidence = new EvidenceService(kernel, this.evidence.files, this.evidence.allowRawModelPayload), attempts = new AttemptService(kernel, evidence); return { kernel, evidence, attempts, gate: new ExecutionGate(kernel, evidence, attempts) }; }
    private listen(type: string) {
        if (this.subscriptions.has(type))
            return;
        const adapter = this.registry.adapter(type);
        this.subscriptions.set(type, adapter.streamTaskEvents((event, raw) => this.capture(event, raw)));
        if (!this.permissionObserved.has(type)) {
            const observe = Reflect.get(adapter, 'setPermissionObserver');
            if (typeof observe === 'function') {
                this.permissionObserved.add(type);
                observe.call(adapter, (decision: DshPermissionDecision, context: PermissionObservationContext) => this.observePermission(context.sessionId, decision, context));
            }
        }
    }
    private observePermission(sessionId: string, decision: DshPermissionDecision, context: PermissionObservationContext) {
        try {
            const d = this.store.atomic(tx => {
                const s = tx.agentList('agent_sessions').find(x => x.externalSessionId === sessionId);
                return s ? tx.agentList('agent_dispatches').find(x => x.sessionId === s.id) : undefined;
            });
            if (!d)
                return;
            this.evidence.recorder('SYSTEM_VERIFICATION', 'dsh-permission-policy').record({ attemptId: d.binding.attemptId, operationId: d.binding.operationId, evidenceType: 'AGENT_PERMISSION_DECISION', content: { decision, permission_context: context } }, `agent-permission/${d.id}/${decision.tool_call_id}`);
        }
        catch { /* A rejected observation must not change the live decision. */ }
    }
    private patchSession(id: string, changes: Partial<AgentSession>) {
        return this.store.atomic(tx => {
            const s = tx.agentGet('agent_sessions', id), next = SessionSchema.parse({ ...s, ...changes, rowVersion: s.rowVersion + 1, updatedAt: this.kernel.runtime.now() });
            tx.agentReplace('agent_sessions', next, s.rowVersion);
            for (const d of tx.agentList('agent_dispatches').filter(d => d.sessionId === s.id))
                this.kernel.emit(tx, tx.get('task_attempts', d.binding.attemptId), 'agent.session_status', s.id, 'agent-session', next.status, 'Agent session lifecycle observation changed');
            return next;
        });
    }
    async createSession(projectId: string, profileId: string, workspaceAlias: string, key: string, scope?: AgentSessionScope): Promise<AgentSession> {
        Id.parse(projectId);
        const profile = this.registry.profile(profileId);
        ensure(profile.permissionScope.projectIds.includes(projectId) && profile.permissionScope.workspaceAliases.includes(workspaceAlias) && profile.permissionScope.allowPathDisclosure, 'UNAUTHORIZED_SESSION', 'Profile has not authorized project/workspace/cwd disclosure');
        const cwd = this.workspaces.authorize(projectId, workspaceAlias);
        this.listen(profile.adapterType);
        const begun = this.store.atomic(tx => {
            const old = tx.agentList('agent_sessions').find(s => s.creationKey === key);
            if (old) {
                ensure(old.projectId === projectId && old.profileId === profileId && old.workspaceAlias === workspaceAlias, 'IDEMPOTENCY_CONFLICT', 'Session key changed scope');
                return { fresh: false, session: old };
            }
            ensure(!tx.agentList('agent_sessions').some(s => s.projectId === projectId && s.workspaceAlias === workspaceAlias && s.status !== 'CLOSED' && s.limitation?.startsWith('ISOLATED:')), 'QUARANTINED_WORKSPACE', 'Use a separate workspace while old execution stop remains unconfirmed');
            ensure(tx.agentList('agent_sessions').filter(s => s.profileId === profileId && !['CLOSED'].includes(s.status)).length < profile.concurrencyLimit, 'AGENT_CONCURRENCY_LIMIT', 'Profile session concurrency exhausted');
            const s = SessionSchema.parse({ ...this.kernel.meta(), projectId, profileId, workspaceAlias, externalSessionId: null, status: 'CREATING', connectionEpoch: 1, creationKey: key, capabilities: this.registry.adapter(profile.adapterType).describeCapabilities(), limitation: null });
            tx.agentInsert('agent_sessions', s);
            return { fresh: true, session: s };
        });
        if (!begun.fresh)
            return begun.session;
        try {
            const external = await this.registry.adapter(profile.adapterType).createSession({ cwd, profile, ...(scope ? { scope } : {}) });
            // A paid dispatch is only authorized once the live session has advertised
            // its model catalog; the billing guard starts from a provisional admission.
            this.live?.setModelAdmission(external.configuration);
            return this.patchSession(begun.session.id, { status: 'OPEN', externalSessionId: external.externalSessionId, configuration: redactEvidenceData(external.configuration) });
        }
        catch {
            return this.patchSession(begun.session.id, { status: 'UNKNOWN', limitation: 'Session creation/configuration outcome unavailable; no automatic duplicate create' });
        }
    }
    session(id: string, projectId: string) { return this.store.atomic(tx => { const s = tx.agentGet('agent_sessions', Id.parse(id)); ensure(s.projectId === Id.parse(projectId), 'UNAUTHORIZED_SESSION', 'Session belongs to another project'); return s; }); }
    async resumeSession(id: string, projectId: string) {
        const s = this.session(id, projectId), profile = this.registry.profile(s.profileId);
        ensure(s.externalSessionId && !['CREATING', 'RESUMING', 'CLOSING'].includes(s.status), 'SESSION_NOT_RESUMABLE', 'Session identity unavailable or lifecycle transition still pending');
        ensure(!this.store.atomic(tx => tx.agentList('agent_dispatches').some(d => d.sessionId === id && d.transportStatus !== 'SETTLED')), 'UNKNOWN_PROMPT', 'Cannot resume an unresolved prompt as new work; no native task query/replay');
        this.listen(profile.adapterType);
        const resumed = this.store.atomic(tx => {
            const current = tx.agentGet('agent_sessions', id);
            ensure(current.rowVersion === s.rowVersion, 'CONFLICT', 'Session changed before resume');
            ensure(tx.agentList('agent_sessions').filter(x => x.profileId === profile.id && x.id !== id && x.status !== 'CLOSED').length < profile.concurrencyLimit, 'AGENT_CONCURRENCY_LIMIT', 'Resume would exceed profile concurrency');
            const next = { ...current, status: 'RESUMING' as const, connectionEpoch: current.connectionEpoch + 1, rowVersion: current.rowVersion + 1, updatedAt: this.kernel.runtime.now() };
            tx.agentReplace('agent_sessions', next, current.rowVersion);
            return next;
        });
        try {
            const external = await this.registry.adapter(profile.adapterType).resumeSession({ externalSessionId: s.externalSessionId, cwd: this.workspaces.authorize(projectId, s.workspaceAlias), profile });
            return this.patchSession(resumed.id, { status: 'OPEN', configuration: redactEvidenceData(external.configuration), limitation: 'History restored without replay; no external process/task resume claim' });
        }
        catch {
            return this.patchSession(id, { status: 'UNKNOWN', limitation: 'Resume did not establish session ownership' });
        }
    }
    async closeSession(id: string, projectId: string) {
        this.session(id, projectId);
        const existing = this.closing.get(id);
        if (existing)
            return existing;
        const promise = this.closeSessionInternal(id, projectId);
        this.closing.set(id, promise);
        try {
            return await promise;
        }
        finally {
            this.closing.delete(id);
        }
    }
    private async closeSessionInternal(id: string, projectId: string) {
        const s = this.session(id, projectId);
        if (s.status === 'CLOSED' || s.status === 'CLOSING') {
            if (s.status === 'CLOSED') this.releaseWriterLeasesForSession(id);
            return s;
        }
        const profile = this.registry.profile(s.profileId);
        this.patchSession(id, { status: 'CLOSING' });
        if (!s.externalSessionId)
            return this.patchSession(id, { status: 'UNKNOWN', limitation: 'No external identity; closure cannot be confirmed' });
        try {
            const r = await this.registry.adapter(profile.adapterType).closeSession(s.externalSessionId);
            const next = this.patchSession(id, { status: r.confirmed ? 'CLOSED' : 'UNKNOWN', limitation: r.detail });
            // A confirmed ACP close is the trusted end-of-writes observation; the
            // fence is released only for settled operations, never for UNKNOWN.
            if (next.status === 'CLOSED') this.releaseWriterLeasesForSession(id);
            return next;
        }
        catch {
            return this.patchSession(id, { status: 'UNKNOWN', limitation: 'Close unsupported or uncertain; resources not declared released' });
        }
    }
    private recordBillingAdmission(attemptId: string, operationId: string, promptBytes: number, key: string) {
        const billing = this.live?.billing;
        if (!billing)
            return;
        this.evidence.recorder('SYSTEM_VERIFICATION', 'dsh-billing-admission').record({
            attemptId, operationId, evidenceType: 'DSH_BILLING_ADMISSION',
            content: {
                billing_authorization_id: billing.authorization.authorization_id,
                billing_digest: billing.digest,
                provider: billing.authorization.provider,
                model: billing.authorization.model,
                approved_model_value: billing.authorization.approved_model_value,
                credential_route: billing.credential.route,
                credential_reference: billing.credential.reference,
                credential_status: billing.credential.status,
                model_admission: billing.model.status,
                gateway: 'BYPASSED',
                call_path: 'DSH_LLM_TRANSPORT',
                retry_owner: 'DSH',
                max_provider_requests_per_prompt: billing.authorization.max_provider_requests_per_prompt,
                max_prompt_bytes: billing.authorization.max_prompt_bytes,
                max_estimated_units: billing.authorization.max_estimated_units,
                external_account_limit_reference: billing.authorization.external_account_limit_reference,
                prompt_bytes: promptBytes,
            },
        }, `${key}/billing-admission`);
    }
    async dispatch(attemptId: string, sessionId: string, prompt: string, key: string, paid?: {
        pricingId: string;
        estimate: Usage;
    }, beforeSend?: () => void): Promise<AgentDispatch> {
        const a = this.attempts.get(Id.parse(attemptId)), s = this.session(sessionId, a.projectId), profile = this.registry.profile(s.profileId);
        ensure(s.status === 'OPEN' && s.externalSessionId, 'SESSION_NOT_OPEN', 'Session not open');
        ensure(prompt.length > 0 && Buffer.byteLength(prompt) <= 262144, 'PROMPT_LIMIT', 'Prompt size invalid');
        this.listen(profile.adapterType);
        if (a.status === 'CREATED') this.attempts.start(a.id, profile.adapterType, s.externalSessionId, `${key}/start`);
        else ensure(a.status === 'DISPATCHING' && a.agentAdapterId === profile.adapterType && a.agentSessionId === s.externalSessionId, 'ATTEMPT_SESSION_MISMATCH', 'Attempt must be prepared for this exact session');
        const payload = { action: 'prompt', sessionId, prompt }, op = this.operations.prepare({ attemptId: a.id, operationType: 'AGENT_DISPATCH', provider: this.operationProvider, modelId: paid ? profile.defaultModel ?? 'profile-bound' : null, idempotencyKey: `${key}/operation`, payload, paid: !!paid, pricingSnapshotId: paid?.pricingId ?? null }, `${key}/prepare`);
        // The hold precedes the dispatch row and every external send. A rejected hold
        // leaves only a durable unsent operation, which is cancelled, not resent.
        this.assertCurrentAttempt(a.id);
        try { this.acquireWriterLease(a, s, op.id, false); }
        catch (error) { this.operations.cancelPrepared(op.id, `${key}/fence-cancel`); throw error; }
        let d;
        try {
            d = this.store.atomic(tx => {
                const old = tx.agentList('agent_dispatches').find(d => d.binding.operationId === op.id);
                if (old)
                    return old;
                const current = tx.get('task_attempts', a.id);
                this.kernel.assertActive(tx, current);
                if (this.live)
                    this.live.authorizeIn(tx, { projectId: a.projectId, workspaceAlias: s.workspaceAlias, workspaceRoot: this.workspaces.authorize(a.projectId, s.workspaceAlias), profileDefaultModel: profile.defaultModel, attemptId: a.id, promptBytes: Buffer.byteLength(prompt) });
                ensure(!tx.agentList('agent_dispatches').some(d => d.sessionId === sessionId), 'SESSION_ALREADY_BOUND', 'Use a separate session for each Attempt');
                const d = DispatchSchema.parse({ ...this.kernel.meta(), sessionId, binding: { projectId: a.projectId, taskId: a.taskId, attemptId: a.id, operationId: op.id, planVersionId: a.planVersionId, executionGeneration: a.executionGeneration, idempotencyKey: op.idempotencyKey }, fingerprint: op.requestFingerprint, transportStatus: 'PREPARED', externalTaskId: null, result: null, controlEpoch: s.connectionEpoch });
                tx.agentInsert('agent_dispatches', d);
                return d;
            });
        }
        catch (error) {
            try { this.operations.cancelPrepared(op.id, `${key}/live-cancel`); } catch { /* Unsent operation remains auditable. */ }
            this.releaseWriterLease(op.id);
            throw error;
        }
        if (paid) {
            const reserved = this.budget.reserve(op.id, paid.estimate, `${key}/reserve`);
            ensure(reserved.allowed, 'BUDGET_EXCEEDED', 'Agent dispatch prevented by budget');
        }
        this.recordBillingAdmission(a.id, op.id, Buffer.byteLength(prompt), key);
        if(beforeSend)this.sendGuards.set(op.id,beforeSend);
        let outcome;
        try { outcome = await this.operations.dispatch(op.id, payload, `${key}/send`, Math.min(profile.timeoutPolicy.requestMs + 1000, 3600000)); }
        catch (error) {
            // Only a never-started send is provably safe to unlock; the operation
            // retains its durable dispatch count for that decision.
            const current = this.operations.get(op.id);
            if (current.dispatchCount === 0) this.releaseWriterLease(op.id);
            throw error;
        }
        finally { this.sendGuards.delete(op.id); }
        if (['SUCCEEDED', 'FAILED'].includes(outcome.status))
            await this.closeSession(sessionId, a.projectId);
        return this.getDispatch(d.id);
    }
    /** Prepares an unpaid protocol dispatch in the caller's existing claim transaction. No I/O. */
    prepareDispatchIn(tx:AgentTransaction,attemptId:string,sessionId:string,prompt:string,key:string,invocationId?:string):AgentDispatch {
        const a=tx.get('task_attempts',attemptId),s=tx.agentGet('agent_sessions',sessionId),profile=tx.agentGet('agent_profiles',s.profileId);
        this.kernel.assertActive(tx,a);
        ensure(s.projectId===a.projectId&&s.status==='OPEN'&&s.externalSessionId,'SESSION_NOT_OPEN','Prepared session must be open and same-project');
        ensure(['DISPATCHING','RUNNING'].includes(a.status)&&a.assignedRole===profile.agentId,'ATTEMPT_SESSION_MISMATCH','Prepared Builder must own the executing Attempt');
        ensure(Buffer.byteLength(prompt)>0&&Buffer.byteLength(prompt)<=262144,'PROMPT_LIMIT','Prompt size invalid');
        const existing=tx.agentList('agent_dispatches').filter(d=>d.binding.attemptId===a.id);
        ensure(!existing.some(d=>{const prior=tx.get('external_operations',d.binding.operationId),priorSession=tx.agentGet('agent_sessions',d.sessionId);return !['SUCCEEDED','FAILED','CANCELLED'].includes(prior.status)||(d.sessionId!==sessionId&&priorSession.status!=='CLOSED');}),'UNKNOWN_PROMPT','Previous Builder side effects must be settled and any other Session closed');
        ensure(!tx.agentList('agent_dispatches').some(d=>d.sessionId===s.id&&d.binding.attemptId!==a.id),'SESSION_ALREADY_BOUND','Session is bound to another Attempt');
        const kernel=new ExecutionKernel({atomic:body=>body(tx)},this.kernel.runtime),budget=new BudgetService(kernel,this.evidence);
        const operations=new OperationService(kernel,this.evidence,budget,[this.operations.adapter(this.operationProvider)]);
        const payload={action:'prompt',sessionId,prompt};
        const op=operations.prepare({attemptId:a.id,operationType:'AGENT_DISPATCH',provider:this.operationProvider,modelId:null,idempotencyKey:`${key}/operation`,payload,paid:false,pricingSnapshotId:null,...(invocationId?{invocationId}:{})},`${key}/prepare`);
        if(this.live)this.live.authorizeIn(tx,{projectId:a.projectId,workspaceAlias:s.workspaceAlias,workspaceRoot:this.workspaces.authorize(a.projectId,s.workspaceAlias),profileDefaultModel:profile.defaultModel,attemptId:a.id,promptBytes:Buffer.byteLength(prompt)});
        const d=DispatchSchema.parse({...kernel.meta(),sessionId,binding:{projectId:a.projectId,taskId:a.taskId,attemptId:a.id,operationId:op.id,planVersionId:a.planVersionId,executionGeneration:a.executionGeneration,idempotencyKey:op.idempotencyKey},fingerprint:op.requestFingerprint,transportStatus:'PREPARED',externalTaskId:null,result:null,controlEpoch:s.connectionEpoch});
        tx.agentInsert('agent_dispatches',d);return d;
    }
    /** Only the persisted never-sent Operation can advance. Replaying DISPATCHING is forbidden. */
    async sendPrepared(dispatchId:string,prompt:string,key:string,beforeSend?:()=>void):Promise<AgentDispatch> {
        const d=this.getDispatch(dispatchId),s=this.session(d.sessionId,d.binding.projectId),profile=this.registry.profile(s.profileId),op=this.operations.get(d.binding.operationId);
        ensure(op.status==='PREPARED'&&op.dispatchCount===0&&op.dispatchStartedAt===null,'UNSAFE_DISPATCH','Only a provably unsent prepared Agent operation may continue');
        if(op.invocationId)requireRoleSendGuard(beforeSend,op.invocationId,op.id);
        const payload={action:'prompt',sessionId:s.id,prompt};
        ensure(this.kernel.runtime.hash(payload)===d.fingerprint&&d.fingerprint===op.requestFingerprint,'DISPATCH_MISMATCH','Prepared Agent input changed');
        this.listen(profile.adapterType);
        const adapter=this.registry.adapter(profile.adapterType);
        const observed=s.externalSessionId?await adapter.getSession(s.externalSessionId):null;
        if(observed?.status!=='OPEN'){
            ensure(s.externalSessionId&&s.status==='OPEN'&&adapter.describeCapabilities().some(c=>c.name==='session_resume'&&c.support==='SUPPORTED'),'SESSION_NOT_RESUMABLE','Unsent session binding cannot be restored safely');
            this.store.atomic(tx=>{const current=tx.get('external_operations',op.id);ensure(current.status==='PREPARED'&&current.dispatchCount===0&&current.dispatchStartedAt===null&&!tx.agentList('agent_event_receipts').some(r=>r.observation.dispatchId===d.id),'UNKNOWN_PROMPT','Only a session with no sent prompt or received execution event can restore its initial binding');});
            this.patchSession(s.id,{status:'RESUMING'});
            try{const restored=await adapter.resumeSession({externalSessionId:s.externalSessionId,cwd:this.workspaces.authorize(s.projectId,s.workspaceAlias),profile});ensure(restored.externalSessionId===s.externalSessionId,'SESSION_IDENTITY_CHANGED','Resume changed remote Session identity');this.patchSession(s.id,{status:'OPEN',configuration:redactEvidenceData(restored.configuration),limitation:'Restored local control of a provably never-submitted prompt; no execution replay'});}
            catch{this.patchSession(s.id,{status:'UNKNOWN',limitation:'Unsent Session binding recovery could not be confirmed'});throw Error('SESSION_RECOVERY_UNKNOWN');}
        }
        if(beforeSend)this.sendGuards.set(op.id,beforeSend);
        // Attach to a hold persisted by a crashed composition, otherwise acquire
        // before any prompt can reach the external peer.
        this.assertCurrentAttempt(d.binding.attemptId);
        if(this.live)this.store.atomic(tx=>this.live!.authorizeIn(tx,{projectId:d.binding.projectId,workspaceAlias:s.workspaceAlias,workspaceRoot:this.workspaces.authorize(d.binding.projectId,s.workspaceAlias),profileDefaultModel:profile.defaultModel,attemptId:d.binding.attemptId,promptBytes:Buffer.byteLength(prompt)}));
        this.recordBillingAdmission(d.binding.attemptId, op.id, Buffer.byteLength(prompt), key);
        this.acquireWriterLease({projectId:d.binding.projectId,taskId:d.binding.taskId,id:d.binding.attemptId,executionGeneration:d.binding.executionGeneration},s,d.binding.operationId,true);
        try {
            const outcome=await this.operations.dispatch(op.id,payload,`${key}/send`,Math.min(profile.timeoutPolicy.requestMs+1000,3600000));
            if(!this.keepOpenAfterSuccess&&['SUCCEEDED','FAILED'].includes(outcome.status))await this.closeSession(s.id,s.projectId);
            return this.getDispatch(d.id);
        }catch(error){
            const current=this.operations.get(op.id);
            if(current.dispatchCount===0)this.releaseWriterLease(op.id);
            throw error;
        }finally{this.sendGuards.delete(op.id);}
    }
    private async transport(request: OperationRequest) {
        const p = z.discriminatedUnion('action', [z.strictObject({ action: z.literal('prompt'), sessionId: Id, prompt: z.string() }), z.strictObject({ action: z.literal('cancel'), dispatchId: Id, cancellationId: Id })]).parse(request.payload);
        if (p.action === 'cancel') {
            const d = this.getDispatch(p.dispatchId), s = this.session(d.sessionId, d.binding.projectId), profile = this.registry.profile(s.profileId);
            const answer = await this.registry.adapter(profile.adapterType).cancelTask(d.id, profile.timeoutPolicy.cancelMs);
            const e = this.evidence.recorder('RUNTIME_OBSERVATION', 'agent-cancellation-protocol').record({ attemptId: d.binding.attemptId, operationId: request.operationId, evidenceType: 'AGENT_EXECUTION_LOG', content: answer }, `cancel/${p.cancellationId}/observation`);
            this.store.atomic(tx => { const c = tx.agentGet('agent_cancellations', p.cancellationId); tx.agentReplace('agent_cancellations', { ...c, status: answer.status, evidenceIds: [e.id], detail: answer.detail, rowVersion: c.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, c.rowVersion); });
            return { status: answer.status === 'CANCEL_CONFIRMED' ? 'SUCCEEDED' as const : answer.status === 'CANCEL_FAILED' ? 'FAILED' as const : 'UNKNOWN' as const, externalOperationId: null, usage: null, detail: answer.detail };
        }
        const { d, s } = this.store.atomic(tx => {
            const d = tx.agentList('agent_dispatches').find(d => d.binding.operationId === request.operationId);
            ensure(d && d.fingerprint === request.requestFingerprint, 'DISPATCH_MISMATCH', 'Agent dispatch mapping mismatch');
            const a = tx.get('task_attempts', d.binding.attemptId);
            this.kernel.assertActive(tx, a);
            ensure(a.planVersionId === d.binding.planVersionId && a.executionGeneration === d.binding.executionGeneration && a.projectId === d.binding.projectId && a.taskId === d.binding.taskId, 'STALE_EXECUTION', 'Dispatch binding mismatch');
            const s = tx.agentGet('agent_sessions', d.sessionId);
            ensure(s.id === p.sessionId && s.status === 'OPEN' && s.connectionEpoch === d.controlEpoch, 'STALE_SESSION', 'Session ownership changed');
            tx.agentReplace('agent_dispatches', { ...d, transportStatus: 'DISPATCHING', rowVersion: d.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, d.rowVersion);
            return { d, s };
        });
        const profile = this.registry.profile(s.profileId);
        ensure(s.externalSessionId, 'SESSION_NOT_OPEN', 'No external session identity');
        const activeOperation=this.operations.get(request.operationId);if(activeOperation.invocationId)requireRoleSendGuard(this.sendGuards.get(request.operationId),activeOperation.invocationId,activeOperation.id);
        this.sendGuards.get(request.operationId)?.();
        const submission = await this.registry.adapter(profile.adapterType).submitTask({ localDispatchId: d.id, internalSessionId: s.id, sessionId: s.externalSessionId, connectionEpoch: d.controlEpoch, binding: d.binding, prompt: p.prompt, timeoutMs: profile.timeoutPolicy.requestMs });
        this.store.atomic(tx => { const current = tx.agentGet('agent_dispatches', d.id); tx.agentReplace('agent_dispatches', { ...current, transportStatus: submission.status === 'UNKNOWN' ? 'UNKNOWN' : 'SETTLED', rowVersion: current.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, current.rowVersion); });
        return { status: submission.status === 'ACKNOWLEDGED' ? 'SUCCEEDED' as const : submission.status === 'REJECTED' ? 'FAILED' as const : 'UNKNOWN' as const, externalOperationId: null, usage: null, detail: submission.unavailableReason ?? 'ACP prompt settled; Task completion requires evidence' };
    }
    capture(input: AgentObservation, raw: unknown) {
        const o = ObservationSchema.parse(redactEvidenceData(ObservationSchema.parse(input)));
        return this.store.atomic(tx => {
            const d = tx.agentGet('agent_dispatches', o.dispatchId), s = tx.agentGet('agent_sessions', d.sessionId);
            ensure(o.sessionId === s.id, 'UNAUTHORIZED_SESSION', 'Event session mismatch');
            const related = tx.agentList('agent_event_receipts').filter(r => r.observation.dispatchId === o.dispatchId && r.observation.connectionEpoch === o.connectionEpoch);
            const old = related.find(r => r.observation.receiveSequence === o.receiveSequence);
            const last = related.reduce((n, r) => Math.max(n, r.observation.receiveSequence), 0), ordering = o.connectionEpoch !== s.connectionEpoch ? 'STALE_CONNECTION' : !old && o.receiveSequence !== last + 1 ? 'OUT_OF_ORDER' : o.ordering;
            const fingerprint = this.kernel.runtime.hash(o);
            if (old) {
                ensure(old.contentFingerprint === fingerprint || this.kernel.runtime.hash(old.observation) === this.kernel.runtime.hash({ ...o, ordering: old.observation.ordering }), 'EVENT_IDENTITY_CONFLICT', 'Same receive identity has different content');
                return old;
            }
            const { kernel, evidence } = this.services(tx), a = tx.get('task_attempts', d.binding.attemptId), task = tx.repositories.tasks.get(a.taskId);
            const rawEvent = z.object({ update: z.object({ sessionUpdate: z.string(), content: z.json().optional() }).passthrough() }).passthrough().safeParse(raw);
            const rawContent = !evidence.allowRawModelPayload && rawEvent.success && rawEvent.data.update.sessionUpdate === 'user_message_chunk' ? { ...rawEvent.data, update: { ...rawEvent.data.update, content: { omitted: true, reason: 'Raw user prompt capture disabled' } } } : raw;
            const e = evidence.recorder('RUNTIME_OBSERVATION', 'dsh-acp-wire').record({ attemptId: a.id, operationId: d.binding.operationId, evidenceType: 'AGENT_PROTOCOL_EVENT', content: rawContent }, `agent-wire/${d.id}/${o.connectionEpoch}/${o.receiveSequence}`);
            const id = this.kernel.runtime.id(), event = DomainEventSchema.parse({ id: this.kernel.runtime.id(), eventType: 'agent.normalized', aggregateType: 'task', aggregateId: a.taskId, projectId: a.projectId, runId: task.runId, planVersionId: a.planVersionId, aggregateSequence: tx.repositories.events.nextSequence(a.taskId), payload: { kind: 'external', producer: 'agent-adapter', messageId: id, body: { receiptId: id, dispatchId: d.id } }, occurredAt: kernel.runtime.now(), recordedAt: kernel.runtime.now(), idempotencyKey: `agent-wire/${id}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: a.id, causationId: null });
            tx.repositories.events.append(event);
            const terminal = z.object({ result: AgentResultSchema }).safeParse(o.payload);
            const compact = terminal.success ? AgentResultSchema.parse({ ...terminal.data.result, content: terminal.data.result.content?.slice(0, 3500) ?? null, contentTruncated: (terminal.data.result.content?.length ?? 0) > 3500, summary: terminal.data.result.summary + ((terminal.data.result.content?.length ?? 0) > 3500 ? '; Core excerpt truncated, complete received messages retained in Evidence' : '') }) : null;
            const update = z.object({ update: z.object({ sessionUpdate: z.string(), toolCallId: z.string().optional(), messageId: z.string().optional(), status: z.string().optional(), used: z.number().optional(), size: z.number().optional() }) }).safeParse(o.payload);
            const payload = compact ? { result: compact } : update.success ? JSON.parse(JSON.stringify(update.data.update)) as unknown : { sourceContentHash: kernel.runtime.hash(o.payload) };
            const receipt = AgentReceiptSchema.parse({ ...kernel.meta(), id, contentFingerprint: fingerprint, observation: { ...o, ordering, payload }, rawEvidenceId: e.id, domainEventId: event.id, processed: false, error: ordering === 'LOCAL_RECEIVE_ORDER' ? null : ordering });
            tx.agentInsert('agent_event_receipts', receipt);
            if (o.eventType === 'AGENT_DISCONNECTED') {
                evidence.recorder('RUNTIME_OBSERVATION', 'dsh-process-observer').record({ attemptId: a.id, operationId: d.binding.operationId, evidenceType: 'AGENT_PROCESS_EXIT', content: { transportReason: (o.payload as { transportReason?: unknown }).transportReason ?? 'UNKNOWN', exitCode: (o.payload as { exitCode?: unknown }).exitCode ?? null, exitSignal: (o.payload as { exitSignal?: unknown }).exitSignal ?? null, sessionId: o.sessionId, note: 'Transport/process observation only; not a Task outcome' } }, `agent-process/${d.id}/${o.connectionEpoch}`);
            }
            if (this.live) {
                const tool = z.object({ update: z.object({ sessionUpdate: z.string(), toolCallId: z.string().optional(), title: z.string().optional(), kind: z.string().optional(), status: z.string().optional(), rawInput: z.json().optional() }).passthrough() }).safeParse(o.payload);
                if (tool.success && ['tool_call', 'tool_call_update'].includes(tool.data.update.sessionUpdate))
                    evidence.recorder('RUNTIME_OBSERVATION', 'dsh-tool-lifecycle').record({ attemptId: a.id, operationId: d.binding.operationId, evidenceType: 'AGENT_TOOL_LIFECYCLE', content: { sessionId: o.sessionId, connectionEpoch: o.connectionEpoch, receiveSequence: o.receiveSequence, update: tool.data.update } }, `agent-tool/${d.id}/${o.connectionEpoch}/${o.receiveSequence}`);
            }
            if (compact && ordering === 'LOCAL_RECEIVE_ORDER' && ['AGENT_TASK_COMPLETED', 'AGENT_TASK_FAILED', 'AGENT_TASK_CANCELLED', 'AGENT_TASK_INTERRUPTED'].includes(o.eventType)) {
                tx.agentReplace('agent_dispatches', { ...d, transportStatus: 'SETTLED', result: { ...compact, rawEvidenceIds: [...related.map(r => r.rawEvidenceId), e.id] }, rowVersion: d.rowVersion + 1, updatedAt: kernel.runtime.now() }, d.rowVersion);
            }
            if (o.eventType === 'AGENT_DISCONNECTED')
                tx.agentReplace('agent_sessions', { ...s, status: 'DISCONNECTED', rowVersion: s.rowVersion + 1, updatedAt: kernel.runtime.now() }, s.rowVersion);
            return receipt;
        });
    }
    pump(automaticAcceptance = true): number {
        return this.store.atomic(tx => {
            let count = 0;
            const ready = tx.repositories.events.list().filter(e => e.eventType === 'agent.observation_ready');
            for (const event of ready) {
                if (event.payload.kind !== 'external')
                    continue;
                const body = z.object({ receiptId: Id, dispatchId: Id }).parse(event.payload.body), r = tx.agentGet('agent_event_receipts', body.receiptId);
                if (r.processed)
                    continue;
                ensure(event.causationId === r.domainEventId && event.aggregateId === tx.agentGet('agent_dispatches', body.dispatchId).binding.taskId, 'INVALID_AGENT_EVENT', 'Observation work does not match source');
                const terminal = r.observation.ordering === 'LOCAL_RECEIVE_ORDER' && ['AGENT_TASK_COMPLETED', 'AGENT_TASK_FAILED', 'AGENT_TASK_CANCELLED'].includes(r.observation.eventType), d = tx.agentGet('agent_dispatches', r.observation.dispatchId), s = tx.agentGet('agent_sessions', d.sessionId), op = tx.get('external_operations', d.binding.operationId);
                if (terminal && (!['SUCCEEDED', 'FAILED'].includes(op.status) || s.status !== 'CLOSED'))
                    continue;
                const { kernel, evidence, attempts, gate } = this.services(tx), a = tx.get('task_attempts', d.binding.attemptId), current = kernel.active(tx, a) && !['INTERRUPTED', 'CANCELLED', 'FAILED', 'SUCCEEDED'].includes(a.status);
                if (terminal && d.result && !tx.agentList('agent_cancellations').some(c => c.dispatchId === d.id)) {
                    if (current && a.status === 'DISPATCHING' && op.status === 'SUCCEEDED')
                        attempts.acknowledge(a.id, `agent/${d.id}/ack`);
                    if (current && op.status === 'FAILED') {
                        attempts.moveIn(tx, a, 'FAILED', 'ACP prompt failed');
                        const task = tx.repositories.tasks.get(a.taskId);
                        if (task.status === 'DISPATCHING')
                            new Core(tx.application, kernel.runtime).transition(task.id, task.rowVersion, 'BLOCKED', 'Agent dispatch failed', { quiescent: true }, `agent/${d.id}/failed`);
                    }
                    this.collect(tx, d, evidence);
                    if (automaticAcceptance) gate.submit(a.id, d.result.content || d.result.summary, `agent/${d.id}/gate`);
                }
                tx.agentReplace('agent_event_receipts', { ...r, processed: true, rowVersion: r.rowVersion + 1, updatedAt: kernel.runtime.now() }, r.rowVersion);
                count++;
            }
            return count;
        });
    }
    private collect(tx: AgentTransaction, d: AgentDispatch, evidence: EvidenceService) {
        const result = d.result;
        if (!result)
            return;
        const s = tx.agentGet('agent_sessions', d.sessionId), p = tx.agentGet('agent_profiles', s.profileId), task = tx.repositories.tasks.get(d.binding.taskId), recorder = evidence.recorder('RUNTIME_OBSERVATION', 'authorized-file-collector');
        const outputs: {
            inputId: string;
            evidenceId: string;
        }[] = [];
        for (const [i, ref] of result.artifacts.entries())
            try {
                ensure(p.permissionScope.readArtifacts, 'UNAUTHORIZED_ARTIFACT', 'Profile cannot read artifacts');
                const file = this.workspaces.readArtifact(d.binding.projectId, s.workspaceAlias, ref.uri, ref.claimedHash), body = z.object({ inputId: z.string(), inputHash: z.string() }).parse(file.content);
                const content = { ...z.record(z.string(), z.json()).parse(file.content), runtimeSource: { name: file.name, observedHash: file.contentHash, source: 'AUTHORIZED_FILE_READ' } };
                const e = recorder.record({ attemptId: d.binding.attemptId, operationId: d.binding.operationId, evidenceType: 'FILE_ARTIFACT', content }, `agent/${d.id}/artifact/${i}`);
                evidence.verify(e.id);
                outputs.push({ inputId: body.inputId, evidenceId: e.id });
            }
            catch {
                recorder.record({ attemptId: d.binding.attemptId, operationId: d.binding.operationId, evidenceType: 'ARTIFACT_COLLECTION_ERROR', content: { index: i, reason: 'Artifact path, hash, size, content or permission validation failed' } }, `agent/${d.id}/artifact-error/${i}`);
            }
        // Source outputs are read from the approved workspace and hashed here. The
        // Baseline-mapped source files can include package.json or other JSON
        // configuration. Declared JSON artifacts still use the envelope path.
        const inputs = task.spec.executionContract?.inputManifest ?? [], declared = new Set(task.spec.expectedOutputs.filter(relativePath => result.artifacts.some(ref => declaresPath(ref.uri, relativePath))));
        for (const [i, relativePath] of task.spec.expectedOutputs.entries())
            if ((!/\.json$/i.test(relativePath) || inputs[i]?.id === `baseline-${i}`) && !declared.has(relativePath))
                try {
                    ensure(p.permissionScope.readArtifacts, 'UNAUTHORIZED_ARTIFACT', 'Profile cannot read artifacts');
                    ensure(this.workspaces.readExpectedArtifact, 'UNSAFE_ARTIFACT', 'Workspace host cannot read pre-approved source outputs');
                    const input = inputs[i];
                    ensure(input, 'ARTIFACT_INPUT_MAPPING', `Approved input manifest has no entry for ${relativePath}`);
                    const file = this.workspaces.readExpectedArtifact!(d.binding.projectId, s.workspaceAlias, relativePath);
                    const content = { kind: 'SOURCE_ARTIFACT', inputId: input.id, inputHash: input.contentHash, text: file.content, runtimeSource: { name: file.name, observedHash: file.contentHash, source: 'AUTHORIZED_FILE_READ' } };
                    const e = recorder.record({ attemptId: d.binding.attemptId, operationId: d.binding.operationId, evidenceType: 'FILE_ARTIFACT', content }, `agent/${d.id}/expected/${i}`);
                    evidence.verify(e.id);
                    outputs.push({ inputId: input.id, evidenceId: e.id });
                }
                catch {
                    recorder.record({ attemptId: d.binding.attemptId, operationId: d.binding.operationId, evidenceType: 'ARTIFACT_COLLECTION_ERROR', content: { index: i, reason: 'Pre-approved source output could not be read or its input mapping is unavailable', path: relativePath } }, `agent/${d.id}/expected-error/${i}`);
                }
        if (task.spec.executionContract?.completionConditions.requireInputOutputMapping)
            evidence.verify(recorder.record({ attemptId: d.binding.attemptId, operationId: null, evidenceType: 'FILE_MANIFEST', content: { inputs: task.spec.executionContract.inputManifest ?? [], outputs } }, `agent/${d.id}/manifest`).id);
        recorder.record({ attemptId: d.binding.attemptId, operationId: null, evidenceType: 'AGENT_EXECUTION_LOG', content: { attemptId: d.binding.attemptId, quiescent: s.status === 'CLOSED', basis: 'Successful ACP session/close; protocol observation, not real OS verification' } }, `agent/${d.id}/quiescent`);
        // ACP usage is context occupancy only. It is never inserted as a settled
        // model charge; provider billing remains UNKNOWN in this phase.
        const observability = Reflect.get(this.registry.adapter(p.adapterType), 'usageObservability') as unknown ?? { acpUsageIsContextOccupancyOnly: true, billableTokensAvailable: false, providerRequestIdAvailable: false, billingStatus: 'UNKNOWN' };
        const occupancy = tx.agentList('agent_event_receipts').filter(r => r.observation.dispatchId === d.id && r.observation.eventType === 'AGENT_USAGE_REPORTED').length > 0;
        recorder.record({ attemptId: d.binding.attemptId, operationId: d.binding.operationId, evidenceType: 'AGENT_USAGE_OBSERVABILITY', content: { ...(observability as Record<string, unknown>), contextOccupancyObserved: occupancy, provider_billing: 'UNKNOWN', settled: false } }, `agent/${d.id}/usage-observability`);
    }
    async cancel(dispatchId: string, key: string) {
        const d = this.getDispatch(Id.parse(dispatchId)), a = this.attempts.get(d.binding.attemptId);
        const h = this.kernel.runtime.hash({ kind: 'agent-cancel', dispatchId: d.id, key }), cancellationId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
        const prior = this.store.atomic(tx => tx.agentList('agent_cancellations').find(c => c.id === cancellationId));
        if (prior && prior.status !== 'CANCEL_REQUESTED')
            return prior;
        this.store.atomic(tx => { this.kernel.assertActive(tx, tx.get('task_attempts', a.id)); });
        const op = this.operations.prepare({ attemptId: a.id, operationType: 'AGENT_CANCEL', provider: this.operationProvider, modelId: null, idempotencyKey: `${key}/operation`, payload: { action: 'cancel', dispatchId: d.id, cancellationId }, paid: false, pricingSnapshotId: null }, `${key}/prepare`);
        const c = this.store.atomic(tx => {
            const prior = tx.agentList('agent_cancellations').find(c => c.operationId === op.id);
            if (prior)
                return prior;
            const c = CancellationSchema.parse({ ...this.kernel.meta(), id: cancellationId, dispatchId: d.id, operationId: op.id, status: 'CANCEL_REQUESTED', evidenceIds: [], detail: 'Cancellation intent persisted; no external confirmation' });
            tx.agentInsert('agent_cancellations', c);
            return c;
        });
        return this.dispatchCancellation(d, c, key);
    }
    private async dispatchCancellation(d: AgentDispatch, c: z.infer<typeof CancellationSchema>, key: string) {
        const payload = { action: 'cancel', dispatchId: d.id, cancellationId: c.id };
        await this.operations.dispatch(c.operationId, payload, `${key}/send`);
        const current = this.store.atomic(tx => tx.agentGet('agent_cancellations', c.id));
        if (current.status === 'CANCEL_CONFIRMED') {
            const s = await this.closeSession(d.sessionId, d.binding.projectId);
            if (s.status === 'CLOSED')
                await this.isolate(d.id, `${key}/isolate`);
        }
        return this.store.atomic(tx => tx.agentGet('agent_cancellations', c.id));
    }
    async isolate(id: string, key: string) {
        const d = this.getDispatch(id), a = this.attempts.get(d.binding.attemptId);
        if (['INTERRUPTED', 'CANCELLED', 'FAILED', 'SUCCEEDED'].includes(a.status))
            return a;
        const s = this.session(d.sessionId, d.binding.projectId);
        const confirmation = s.status === 'CLOSED' ? { confirmed: true, method: 'ACP_SESSION_CLOSE', detail: 'Protocol close confirmed' } : await this.isolation.isolate({ projectId: d.binding.projectId, attemptId: d.binding.attemptId, workspaceAlias: s.workspaceAlias });
        ensure(confirmation.confirmed, 'ISOLATION_REQUIRED', 'Cancellation uncertainty requires independently confirmed isolation');
        if (s.status !== 'CLOSED')
            this.patchSession(s.id, { limitation: 'ISOLATED: workspace quarantined until protocol close is confirmed' });
        const e = this.evidence.recorder('RUNTIME_OBSERVATION', 'isolation-authority').record({ attemptId: d.binding.attemptId, operationId: null, evidenceType: 'AGENT_EXECUTION_LOG', content: { attemptId: d.binding.attemptId, isolated: true, ...confirmation } }, `${key}/evidence`);
        return this.attempts.isolate(d.binding.attemptId, e.id, `${key}/attempt`);
    }
    async reconcileCancellation(id: string, key: string) {
        const c = this.store.atomic(tx => tx.agentGet('agent_cancellations', Id.parse(id))), d = this.getDispatch(c.dispatchId), op = await this.operations.reconcile(c.operationId, key);
        const result = this.store.atomic(tx => { const current = tx.agentGet('agent_cancellations', id), next = { ...current, status: op.status === 'SUCCEEDED' ? 'CANCEL_CONFIRMED' as const : op.status === 'FAILED' ? 'CANCEL_FAILED' as const : 'CANCEL_UNKNOWN' as const, detail: op.status === 'MANUAL_REVIEW' ? 'MANUAL_REVIEW_REQUIRED: no independent DSH cancellation query' : 'Reconciled from correlated prompt response', rowVersion: current.rowVersion + 1, updatedAt: this.kernel.runtime.now() }; tx.agentReplace('agent_cancellations', next, current.rowVersion); return next; });
        if (result.status === 'CANCEL_CONFIRMED') {
            const s = await this.closeSession(d.sessionId, d.binding.projectId), a = this.attempts.get(d.binding.attemptId);
            if (s.status === 'CLOSED' && !['INTERRUPTED', 'CANCELLED', 'FAILED', 'SUCCEEDED'].includes(a.status) && this.store.atomic(tx => this.kernel.active(tx, a)))
                await this.isolate(d.id, `${key}/isolate`);
        }
        return result;
    }
    recover() {
        let count = this.operations.recover();
        const settled = this.store.atomic(tx => {
            for (const s of tx.agentList('agent_sessions'))
                if (['CREATING', 'RESUMING', 'CLOSING'].includes(s.status)) {
                    const profile = tx.agentGet('agent_profiles', s.profileId);
                    if (Date.parse(s.updatedAt) + profile.timeoutPolicy.requestMs <= Date.parse(this.kernel.runtime.now())) {
                        tx.agentReplace('agent_sessions', { ...s, status: 'UNKNOWN', limitation: 'Recovery: session lifecycle intent has no confirmed outcome; do not replay automatically', rowVersion: s.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, s.rowVersion);
                        count++;
                    }
                }
            for (const d of tx.agentList('agent_dispatches'))
                if (d.transportStatus === 'DISPATCHING' && tx.get('external_operations', d.binding.operationId).status === 'UNKNOWN') {
                    tx.agentReplace('agent_dispatches', { ...d, transportStatus: 'UNKNOWN', rowVersion: d.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, d.rowVersion);
                    count++;
                }
            for (const c of tx.agentList('agent_cancellations'))
                if (c.status === 'CANCEL_REQUESTED' && ['UNKNOWN', 'MANUAL_REVIEW'].includes(tx.get('external_operations', c.operationId).status)) {
                    tx.agentReplace('agent_cancellations', { ...c, status: 'CANCEL_UNKNOWN', detail: 'Recovery: cancellation outcome unknown; manual review may be required', rowVersion: c.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, c.rowVersion);
                    count++;
                }
            return count;
        });
        return settled + this.recoverWriterFences();
    }
    async reconcile(id: string, key: string) {
        const d = this.getDispatch(id);
        await this.operations.reconcile(d.binding.operationId, key);
        if (d.result&&!this.keepOpenAfterSuccess)
            await this.closeSession(d.sessionId, d.binding.projectId);
        return this.getDispatch(id);
    }
    getDispatch(id: string) { return this.store.atomic(tx => tx.agentGet('agent_dispatches', Id.parse(id))); }
    dispose() {
        for (const fn of this.subscriptions.values())
            fn();
        this.subscriptions.clear();
    }
}
