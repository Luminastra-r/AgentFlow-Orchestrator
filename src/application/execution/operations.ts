import { z } from 'zod';
import { Id, Key, Text, Revision } from '../../domain/models.js';
import { OperationSchema, ReconciliationSchema, type ExternalOperation } from '../../domain/execution/models.js';
import { assertOperationTransition, assertAttemptTransition } from '../../domain/execution/state-machines.js';
import { Core } from '../core.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import { OperationResponseSchema, QueryResponseSchema, type OperationAdapter, type OperationResponse } from '../../ports/operation-adapter.js';
import type { ExecutionKernel } from './kernel.js';
import type { EvidenceService, EvidenceRecorder } from './evidence.js';
import type { BudgetService } from './budget.js';
import { validateInvocationRole } from './role-attribution.js';
export class OperationService {
    private readonly adapters = new Map<string, OperationAdapter>();
    private readonly providerRecorder: EvidenceRecorder;
    constructor(readonly kernel: ExecutionKernel, readonly evidence: EvidenceService, readonly budget: BudgetService, adapters: readonly OperationAdapter[]) {
        for (const a of adapters) {
            ensure(!this.adapters.has(a.provider), 'DUPLICATE_ADAPTER', 'Provider already registered');
            this.adapters.set(a.provider, a);
        }
        this.providerRecorder = evidence.recorder('PROVIDER_CONFIRMATION', 'operation-adapter');
    }
    adapter(provider: string): OperationAdapter { const a = this.adapters.get(provider); ensure(a, 'MISSING_ADAPTER', 'Operation adapter unavailable'); return a; }
    observe(id:string,token:number,phase:'ACKNOWLEDGED'|'RUNNING'|'USAGE',providerRequestId:string|null):void {
        this.kernel.store.atomic(tx=>{
            let op=tx.get('external_operations',id);
            ensure(op.dispatchToken===token&&['DISPATCHING','ACKNOWLEDGED','RUNNING'].includes(op.status)&&op.dispatchLeaseExpiresAt!==null&&op.dispatchLeaseExpiresAt>this.kernel.runtime.now(),'STALE_OPERATION','Observation fence or lease expired');
            const key=`${token}/${phase}`;
            if(tx.list('model_observations').some(o=>o.operationId===id&&o.node===key))return;
            const now=this.kernel.runtime.now();
            if(op.status==='DISPATCHING')op=this.move(tx,op,'ACKNOWLEDGED',{acknowledgedAt:now,lastObservedAt:now,externalOperationId:providerRequestId});
            if(phase==='RUNNING'&&op.status==='ACKNOWLEDGED')op=this.move(tx,op,'RUNNING',{firstTokenAt:now,lastObservedAt:now,externalOperationId:providerRequestId??op.externalOperationId});
            if(phase==='USAGE')tx.replace('external_operations',{...op,usageReceivedAt:now,lastObservedAt:now,externalOperationId:providerRequestId??op.externalOperationId,rowVersion:op.rowVersion+1,updatedAt:now},op.rowVersion);
            tx.insert('model_observations',{...this.kernel.meta(),operationId:id,node:key,providerRequestId,observedAt:now});
        });
    }
    prepare(input: {
        attemptId: string;
        operationType: string;
        provider: string;
        modelId: string | null;
        idempotencyKey: string;
        payload: unknown;
        paid: boolean;
        pricingSnapshotId: string | null;
        maxDispatches?: number;
        invocationId?: string;
    }, key: string): ExternalOperation {
        const p = z.strictObject({ invocationId:Id.optional(), attemptId: Id, operationType: Key, provider: Text, modelId: Text.nullable(), idempotencyKey: Text, payload: z.json(), paid: z.boolean(), pricingSnapshotId: Id.nullable(), maxDispatches: Revision.max(10).default(3) }).parse(input);
        const adapter = this.adapter(p.provider), fingerprint = this.kernel.runtime.hash(p.payload);
        return this.kernel.command('operation-prepare', key, { ...p, payload: fingerprint }, OperationSchema, tx => {
            const a = tx.get('task_attempts', p.attemptId);
            this.kernel.assertActive(tx, a);
            ensure(['PREPARING', 'DISPATCHING', 'RUNNING'].includes(a.status), 'ATTEMPT_NOT_EXECUTING', 'Attempt cannot prepare work');
            const task = tx.repositories.tasks.get(a.taskId), contract = task.spec.executionContract;
            ensure(contract && contract.expectedOperationTypes.includes(p.operationType), 'UNEXPECTED_OPERATION', 'Operation type not in approved execution contract');
            const existing = tx.list('external_operations').filter(o => o.attemptId === a.id);
            if (contract.maximumOperationCount !== undefined)
                ensure(existing.length < contract.maximumOperationCount, 'OPERATION_LIMIT', 'Operation count limit reached');
            if (p.paid) {
                ensure(p.pricingSnapshotId && p.modelId, 'PRICING_REQUIRED', 'Paid operation requires model and price snapshot');
                const price = tx.get('pricing_snapshots', p.pricingSnapshotId);
                ensure(price.provider === p.provider && price.modelId === p.modelId && price.effectiveAt <= this.kernel.runtime.now() && (!price.effectiveTo || price.effectiveTo > this.kernel.runtime.now()), 'PRICE_MISMATCH', 'Invalid or future price snapshot');
            }
            if (p.paid) {
                const effective = tx.list('pricing_snapshots').filter(price => price.provider === p.provider && price.modelId === p.modelId && price.effectiveAt <= this.kernel.runtime.now() && (!price.effectiveTo || price.effectiveTo > this.kernel.runtime.now())).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt)).at(-1);
                ensure(effective?.id === p.pricingSnapshotId, 'STALE_PRICING', 'New operations must bind the currently effective configured snapshot');
            }
            if(p.invocationId)ensure(!existing.some(o=>o.invocationId===p.invocationId),'INVOCATION_OPERATION_EXISTS','One invocation authorizes exactly one external operation');
            const attribution=p.invocationId?validateInvocationRole(tx,p.invocationId,a.id):null;
            if(attribution)ensure(attribution.role.execution_backend.kind==='MODEL_GATEWAY'?p.operationType==='MODEL_INVOCATION':p.operationType==='AGENT_DISPATCH','ROLE_OPERATION_TYPE','Operation differs from authorized backend');
            const op = OperationSchema.parse({ ...this.kernel.meta(), ...(attribution?{executionRoleId:attribution.executionRoleId,roleContractId:attribution.roleContractId,invocationId:attribution.invocationId}:{}), attemptId: a.id, operationType: p.operationType, provider: p.provider, modelId: p.modelId, idempotencyKey: p.idempotencyKey, requestFingerprint: fingerprint,
                status: 'PREPARED', dispatchStartedAt: null, acknowledgedAt: null, completedAt: null, externalOperationId: null, retrySafety: adapter.capabilities.idempotentSubmit ? 'IDEMPOTENT' : adapter.capabilities.query ? 'QUERYABLE' : 'UNSAFE',
                reconciliationStatus: null, errorCode: null, errorMessage: null, dispatchCount: 0, maxDispatches: p.maxDispatches, dispatchToken: 0, dispatchLeaseExpiresAt: null, paid: p.paid, pricingSnapshotId: p.pricingSnapshotId, reservationId: null });
            tx.insert('external_operations', op);
            this.kernel.emit(tx, a, 'operation.prepared', op.id, 'operation', op.status, op.operationType);
            return op;
        });
    }
    /** Project-scoped planning operation: it has no Task or Attempt and still
     * uses the same Operation, Reservation and Ledger tables. */
    prepareProject(input: {
        projectId: string;
        operationType: string;
        provider: string;
        modelId: string | null;
        idempotencyKey: string;
        payload: unknown;
        paid: boolean;
        pricingSnapshotId: string | null;
        maxDispatches?: number;
        executionRoleId?: string;
        roleContractId?: string;
        invocationId?: string;
    }, key: string): ExternalOperation {
        const p = z.strictObject({ executionRoleId:Key.optional(), roleContractId:Id.optional(), invocationId:Id.optional(), projectId: Id, operationType: Key, provider: Text, modelId: Text.nullable(), idempotencyKey: Text, payload: z.json(), paid: z.boolean(), pricingSnapshotId: Id.nullable(), maxDispatches: Revision.max(10).default(3) }).parse(input);
        const adapter = this.adapter(p.provider), fingerprint = this.kernel.runtime.hash(p.payload);
        return this.kernel.command('operation-prepare-project', key, { ...p, payload: fingerprint }, OperationSchema, tx => {
            tx.repositories.projects.get(p.projectId);
            ensure(!p.executionRoleId || (!p.roleContractId && !p.invocationId), 'ROLE_OPERATION_IDENTITY', 'Project operation carries a role key, not a role invocation');
            if (p.paid) {
                ensure(p.pricingSnapshotId && p.modelId, 'PRICING_REQUIRED', 'Paid operation requires model and price snapshot');
                const price = tx.get('pricing_snapshots', p.pricingSnapshotId);
                ensure(price.provider === p.provider && price.modelId === p.modelId && price.effectiveAt <= this.kernel.runtime.now() && (!price.effectiveTo || price.effectiveTo > this.kernel.runtime.now()), 'PRICE_MISMATCH', 'Invalid or future price snapshot');
                const effective = tx.list('pricing_snapshots').filter(price => price.provider === p.provider && price.modelId === p.modelId && price.effectiveAt <= this.kernel.runtime.now() && (!price.effectiveTo || price.effectiveTo > this.kernel.runtime.now())).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt)).at(-1);
                ensure(effective?.id === p.pricingSnapshotId, 'STALE_PRICING', 'New operations must bind the currently effective configured snapshot');
            }
            ensure(!tx.list('external_operations').some(operation => operation.provider === p.provider && operation.idempotencyKey === p.idempotencyKey), 'IDEMPOTENCY_CONFLICT', 'Project operation identity already exists');
            const op = OperationSchema.parse({ ...this.kernel.meta(), ...(p.executionRoleId?{executionRoleId:p.executionRoleId}:{}), projectId: p.projectId, operationType: p.operationType, provider: p.provider, modelId: p.modelId, idempotencyKey: p.idempotencyKey, requestFingerprint: fingerprint,
                status: 'PREPARED', dispatchStartedAt: null, acknowledgedAt: null, completedAt: null, externalOperationId: null, retrySafety: adapter.capabilities.idempotentSubmit ? 'IDEMPOTENT' : adapter.capabilities.query ? 'QUERYABLE' : 'UNSAFE',
                reconciliationStatus: null, errorCode: null, errorMessage: null, dispatchCount: 0, maxDispatches: p.maxDispatches, dispatchToken: 0, dispatchLeaseExpiresAt: null, paid: p.paid, pricingSnapshotId: p.pricingSnapshotId, reservationId: null });
            tx.insert('external_operations', op);
            this.kernel.emitProject(tx, p.projectId, 'operation.prepared', op.id, 'operation', op.status, op.operationType);
            return op;
        });
    }
    private move(tx: ExecutionTransaction, op: ExternalOperation, status: ExternalOperation['status'], extra: Partial<ExternalOperation> = {}): ExternalOperation {
        assertOperationTransition(op.status, status);
        const next = OperationSchema.parse({ ...op, ...extra, status, rowVersion: op.rowVersion + 1, updatedAt: this.kernel.runtime.now() });
        tx.replace('external_operations', next, op.rowVersion);
        if (op.attemptId !== undefined)
            this.kernel.emit(tx, tx.get('task_attempts', op.attemptId), `operation.${status.toLowerCase()}`, op.id, 'operation', status, op.operationType);
        else
            this.kernel.emitProject(tx, op.projectId!, `operation.${status.toLowerCase()}`, op.id, 'operation', status, op.operationType);
        return next;
    }
    async dispatch(operationId: string, payload: unknown, key: string, leaseMs = 30000, prepareSend?: () => void): Promise<ExternalOperation> {
        const id = Id.parse(operationId), body = z.json().parse(payload);
        const sending=this.get(id);if(sending.paid)this.kernel.store.permits?.assertDispatchPath?.(id,this.adapter(sending.provider).securityManagedSend===true);
        ensure(Number.isInteger(leaseMs) && leaseMs > 0 && leaseMs <= 3600000, 'INVALID_LEASE', 'Invalid dispatch lease');
        const begun = this.kernel.once('dispatch-begin', `${key}/begin`, { id, fingerprint: this.kernel.runtime.hash(body), leaseMs }, OperationSchema, tx => {
            const current = tx.get('external_operations', id);
            if (current.attemptId !== undefined) {
                const a = tx.get('task_attempts', current.attemptId);
                this.kernel.assertActive(tx, a);
                ensure(['PREPARING', 'DISPATCHING', 'RUNNING'].includes(a.status), 'ATTEMPT_NOT_EXECUTING', 'Attempt cannot dispatch new work');
            }
            ensure(current.status === 'PREPARED' && current.requestFingerprint === this.kernel.runtime.hash(body), 'UNSAFE_DISPATCH', 'Operation is not prepared or fingerprint changed');
            ensure(current.dispatchCount < current.maxDispatches, 'OPERATION_RETRY_LIMIT', 'Dispatch limit reached');
            if (current.paid) {
                ensure(current.reservationId, 'BUDGET_REQUIRED', 'Budget must be reserved before dispatch');
                const r = tx.get('budget_reservations', current.reservationId);
                ensure(r.status !== 'SETTLED', 'BUDGET_REQUIRED', 'Fresh reservation required');
            }
            prepareSend?.();
            return this.move(tx, current, 'DISPATCHING', { dispatchCount: current.dispatchCount + 1, dispatchToken: current.dispatchToken + 1, dispatchStartedAt: this.kernel.runtime.now(), dispatchLeaseExpiresAt: new Date(Date.parse(this.kernel.runtime.now()) + leaseMs).toISOString() });
        });
        const op = begun.result;
        if (!begun.fresh) {
            const live = this.get(id);
            ensure(['SUCCEEDED', 'FAILED'].includes(live.status), 'DISPATCH_ALREADY_HANDLED', 'Dispatch already started; reconcile before any resend');
            return live;
        }
        let response: OperationResponse;
        try {
            response = OperationResponseSchema.parse(await this.adapter(op.provider).submit({ operationId: op.id, idempotencyKey: op.idempotencyKey, requestFingerprint: op.requestFingerprint, operationType: op.operationType, payload: body }));
        }
        catch {
            return this.markUnknown(op.id, op.dispatchToken, 'Adapter did not establish an outcome; reconcile external request identity', `${key}/unknown`);
        }
        const record = this.providerRecorder.record({ ...(op.attemptId !== undefined ? { attemptId: op.attemptId } : { projectId: op.projectId! }), operationId: op.id, evidenceType: op.operationType === 'MODEL_INVOCATION' ? 'MODEL_INVOCATION_RECORD' : 'TOOL_EXECUTION_RECORD',
            content: { operationId: op.id, provider: op.provider, requestFingerprint: op.requestFingerprint, ...response } }, `${key}/response-evidence`);
        const result = this.kernel.command('dispatch-result', `${key}/result`, { id, token: op.dispatchToken, response, evidenceId: record.id }, OperationSchema, tx => {
            let current = tx.get('external_operations', id);
            ensure(['DISPATCHING','ACKNOWLEDGED','RUNNING'].includes(current.status) && current.dispatchToken === op.dispatchToken && current.dispatchLeaseExpiresAt && current.dispatchLeaseExpiresAt > this.kernel.runtime.now(), 'STALE_OPERATION', 'Operation result has expired or been reconciled');
            if (response.status === 'UNKNOWN') {
                current = this.move(tx, current, 'UNKNOWN', { externalOperationId: response.externalOperationId??current.externalOperationId, errorMessage: response.detail });
                this.budget.markUnknownIn(tx, current);
                return current;
            }
            if(current.status==='DISPATCHING')current = this.move(tx, current, 'ACKNOWLEDGED', { acknowledgedAt: this.kernel.runtime.now(), externalOperationId: response.externalOperationId });
            if (response.status !== 'ACKNOWLEDGED' && response.status!==current.status)
                current = this.move(tx, current, response.status, { lastObservedAt:this.kernel.runtime.now(), completedAt: ['SUCCEEDED', 'FAILED'].includes(response.status) ? this.kernel.runtime.now() : null, errorMessage: response.status === 'FAILED' ? response.detail : null });
            if (current.paid && (!response.usage || !['SUCCEEDED', 'FAILED'].includes(current.status)))
                this.budget.markUnknownIn(tx, current);
            return current;
        });
        if (result.paid && response.usage && ['SUCCEEDED', 'FAILED'].includes(result.status))
            this.recordUsage(result, response.usage, `${key}/usage`);
        return this.get(id);
    }
    private recordUsage(op: ExternalOperation, usage: NonNullable<OperationResponse['usage']>, key: string): void {
        const e = this.providerRecorder.record({ ...(op.attemptId !== undefined ? { attemptId: op.attemptId } : { projectId: op.projectId! }), operationId: op.id, evidenceType: 'MODEL_USAGE_RECORD', content: { provider: op.provider, modelId: op.modelId, reservationId: op.reservationId, dispatchToken: op.dispatchToken, externalOperationId: op.externalOperationId, usage } }, `${key}/evidence`);
        if (op.reservationId)
            this.budget.settle(op.reservationId, usage, e.id, `${key}/settle`);
    }
    markUnknown(id: string, token: number, reason: string, key: string): ExternalOperation {
        return this.kernel.command('operation-unknown', key, { id: Id.parse(id), token, reason: Text.parse(reason) }, OperationSchema, tx => {
            const op = tx.get('external_operations', id);
            ensure(op.dispatchToken === token, 'STALE_OPERATION', 'Operation fencing token changed');
            const next = this.move(tx, op, 'UNKNOWN', { errorCode: 'RESULT_UNKNOWN', errorMessage: reason, dispatchToken: op.dispatchToken + 1 });
            this.budget.markUnknownIn(tx, next);
            return next;
        });
    }
    async reconcile(id: string, key: string): Promise<ExternalOperation> {
        const begin = this.kernel.command('reconcile-begin', `${key}/begin`, { id: Id.parse(id) }, OperationSchema, tx => {
            const op = tx.get('external_operations', id);
            ensure(['UNKNOWN', 'MANUAL_REVIEW'].includes(op.status), 'NOT_UNKNOWN', 'Only unknown/manual operations can be reconciled');
            return this.move(tx, op, 'RECONCILING', { dispatchToken: op.dispatchToken + 1, dispatchLeaseExpiresAt: new Date(Date.parse(this.kernel.runtime.now()) + 30000).toISOString() });
        });
        let response;
        const adapter = this.adapter(begin.provider);
        try {
            response = adapter.capabilities.query ? QueryResponseSchema.parse(await adapter.query({ operationId: begin.id, idempotencyKey: begin.idempotencyKey, requestFingerprint: begin.requestFingerprint, operationType: begin.operationType, externalOperationId: begin.externalOperationId })) :
                QueryResponseSchema.parse({ outcome: 'MANUAL_REVIEW_REQUIRED', externalOperationId: begin.externalOperationId, usage: null, detail: 'Provider has no query capability' });
        }
        catch {
            response = QueryResponseSchema.parse({ outcome: 'STILL_UNKNOWN', externalOperationId: begin.externalOperationId, usage: null, detail: 'Provider query did not establish an outcome' });
        }
        const e = this.providerRecorder.record({ ...(begin.attemptId !== undefined ? { attemptId: begin.attemptId } : { projectId: begin.projectId! }), operationId: begin.id, evidenceType: 'OPERATION_RECONCILIATION', content: { operationId: begin.id, provider: begin.provider, requestFingerprint: begin.requestFingerprint, ...response } }, `${key}/evidence`);
        const result = this.kernel.command('reconcile-result', `${key}/result`, { id, token: begin.dispatchToken, response, evidenceId: e.id }, OperationSchema, tx => {
            const op = tx.get('external_operations', id);
            ensure(op.status === 'RECONCILING' && op.dispatchToken === begin.dispatchToken && op.dispatchLeaseExpiresAt && op.dispatchLeaseExpiresAt > this.kernel.runtime.now(), 'STALE_OPERATION', 'Reconciliation token changed or lease expired');
            const status = response.outcome === 'CONFIRMED_SUCCEEDED' ? 'SUCCEEDED' : response.outcome === 'CONFIRMED_FAILED' ? 'FAILED' : response.outcome === 'CONFIRMED_NOT_SENT' ? 'PREPARED' : response.outcome === 'STILL_UNKNOWN' ? 'UNKNOWN' : 'MANUAL_REVIEW';
            const next = this.move(tx, op, status, { reconciliationStatus: response.outcome, externalOperationId: response.externalOperationId, completedAt: ['SUCCEEDED', 'FAILED'].includes(status) ? this.kernel.runtime.now() : null });
            tx.insert('operation_reconciliations', ReconciliationSchema.parse({ ...this.kernel.meta(), operationId: id, outcome: response.outcome, basisEvidenceIds: [e.id], queriedAt: this.kernel.runtime.now(), detail: response.detail }));
            if (status === 'PREPARED' && op.reservationId) {
                const r = tx.get('budget_reservations', op.reservationId);
                if (r.status === 'UNKNOWN')
                    tx.replace('budget_reservations', { ...r, status: 'HELD', rowVersion: r.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, r.rowVersion);
            }
            else if (op.paid && (!response.usage || !['SUCCEEDED', 'FAILED'].includes(status)))
                this.budget.markUnknownIn(tx, next);
            return next;
        });
        if (result.paid && response.usage && ['SUCCEEDED', 'FAILED'].includes(result.status))
            this.recordUsage(result, response.usage, `${key}/usage`);
        return this.get(id);
    }
    authorizeRetry(id: string, key: string): ExternalOperation {
        return this.kernel.command('operation-retry', key, { id: Id.parse(id) }, OperationSchema, tx => {
            const op = tx.get('external_operations', id);
            if (op.attemptId !== undefined)
                this.kernel.assertActive(tx, tx.get('task_attempts', op.attemptId));
            ensure(op.dispatchCount < op.maxDispatches, 'OPERATION_RETRY_LIMIT', 'Dispatch limit reached');
            const failed = op.status === 'FAILED';
            ensure(failed || (['UNKNOWN', 'MANUAL_REVIEW'].includes(op.status) && op.retrySafety === 'IDEMPOTENT'), 'UNSAFE_RETRY', 'Unknown non-idempotent operation must be reconciled first');
            ensure(!failed || op.retrySafety !== 'IDEMPOTENT', 'NEW_OPERATION_REQUIRED', 'Confirmed failed idempotent request requires a new Operation/key; replay would return the same billable receipt');
            if (failed && op.reservationId)
                ensure(tx.get('budget_reservations', op.reservationId).status === 'SETTLED', 'UNKNOWN_COST', 'Failed operation billing must be settled before retry');
            return this.move(tx, op, 'PREPARED', { reservationId: failed ? null : op.reservationId, externalOperationId: failed ? null : op.externalOperationId });
        });
    }
    recover(): number {
        return this.kernel.store.atomic(tx => {
            let count = 0;
            for (const op of tx.list('external_operations')) {
                if (op.paid && op.reservationId && ['SUCCEEDED', 'FAILED'].includes(op.status) && tx.get('budget_reservations', op.reservationId).status === 'HELD') {
                    this.budget.markUnknownIn(tx, op);
                    count++;
                    continue;
                }
                if (['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'RECONCILING'].includes(op.status) && op.dispatchLeaseExpiresAt && op.dispatchLeaseExpiresAt <= this.kernel.runtime.now()) {
                    const next = this.move(tx, op, 'UNKNOWN', { dispatchToken: op.dispatchToken + 1, errorCode: 'PROCESS_INTERRUPTED', errorMessage: 'Operation lease expired; external result unknown' });
                    this.budget.markUnknownIn(tx, next);
                    count++;
                    if (op.attemptId === undefined)
                        continue;
                    const a = tx.get('task_attempts', op.attemptId);
                    if (['DISPATCHING', 'RUNNING'].includes(a.status)) {
                        assertAttemptTransition(a.status, 'UNKNOWN');
                        tx.replace('task_attempts', { ...a, status: 'UNKNOWN', rowVersion: a.rowVersion + 1, updatedAt: this.kernel.runtime.now(), failureReason: 'Uncertain external operation after interruption' }, a.rowVersion);
                        if (this.kernel.active(tx, a)) {
                            const task = tx.repositories.tasks.get(a.taskId);
                            if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(task.status))
                                new Core(tx.application, this.kernel.runtime).transition(task.id, task.rowVersion, 'BLOCKED', 'External operation outcome is unknown', {}, `operation-recovery/${op.id}/${op.dispatchToken}`);
                        }
                    }
                }
            }
            for (const a of tx.list('task_attempts'))
                if (['DISPATCHING', 'RUNNING'].includes(a.status) && this.kernel.active(tx, a)) {
                    const task = tx.repositories.tasks.get(a.taskId);
                    if (task.execution && task.execution.leaseExpiresAt <= this.kernel.runtime.now()) {
                        assertAttemptTransition(a.status, 'UNKNOWN');
                        tx.replace('task_attempts', { ...a, status: 'UNKNOWN', failureReason: 'Execution driver lease expired', rowVersion: a.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, a.rowVersion);
                        this.kernel.emit(tx, a, 'attempt.unknown', a.id, 'attempt', 'UNKNOWN', 'Execution driver lease expired; isolation/recovery required');
                        if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(task.status))
                            new Core(tx.application, this.kernel.runtime).transition(task.id, task.rowVersion, 'BLOCKED', 'Execution driver interrupted', {}, `attempt-recovery/${a.id}/${a.rowVersion}`);
                        count++;
                    }
                }
            return count;
        });
    }
    async reconcileCost(id: string, key: string): Promise<ExternalOperation> {
        const op = this.get(Id.parse(id));
        ensure(['SUCCEEDED', 'FAILED'].includes(op.status) && op.paid && op.reservationId, 'INVALID_COST_RECONCILIATION', 'A completed paid operation is required');
        const adapter = this.adapter(op.provider);
        ensure(adapter.capabilities.query, 'MANUAL_REVIEW_REQUIRED', 'Provider usage cannot be queried');
        const response = QueryResponseSchema.parse(await adapter.query({ operationId: op.id, idempotencyKey: op.idempotencyKey, requestFingerprint: op.requestFingerprint, operationType: op.operationType, externalOperationId: op.externalOperationId }));
        ensure(response.usage && (response.outcome === 'CONFIRMED_SUCCEEDED' || response.outcome === 'CONFIRMED_FAILED'), 'UNKNOWN_COST', 'Provider has not confirmed usage');
        this.recordUsage(op, response.usage, key);
        return this.get(id);
    }
    /** Trusted, evidence-based convergence of an UNKNOWN Agent Dispatch after an
     * independently proven local patch. It never confirms provider success and
     * never settles or zeroes an unknown cost; the Operation becomes FAILED so a
     * new Attempt can start without replaying the old prompt. */
    resolveAutomatic(id: string, evidenceId: string, key: string): ExternalOperation {
        return this.kernel.command('operation-auto-resolution', key, { id: Id.parse(id), evidenceId: Id.parse(evidenceId) }, OperationSchema, tx => {
            let op = tx.get('external_operations', id);
            ensure(['UNKNOWN', 'MANUAL_REVIEW'].includes(op.status), 'NOT_UNKNOWN', 'Automatic recovery requires an uncertain operation');
            const e = tx.get('evidence_records', evidenceId), checked = this.evidence.inspect(e);
            this.evidence.assertOwnership(tx, e);
            ensure(e.operationId === id && e.evidenceType === 'AUTOMATIC_RECOVERY_DECISION' && e.evidenceSource === 'SYSTEM_VERIFICATION' && checked.valid, 'RECOVERY_EVIDENCE_REQUIRED', 'Trusted automatic recovery evidence required');
            const proof = z.object({
                operationId: Id, provider: Text, requestFingerprint: z.string(), outcome: z.literal('CONFIRMED_FAILED'),
                policy: z.object({ approvedBy: Text, scope: Text }), facts: z.json(),
            }).parse(checked.content);
            ensure(proof.operationId === id && proof.provider === op.provider && proof.requestFingerprint === op.requestFingerprint, 'RECOVERY_EVIDENCE_MISMATCH', 'Recovery evidence does not identify this request');
            ensure(proof.facts !== null && typeof proof.facts === 'object' && !Array.isArray(proof.facts), 'RECOVERY_EVIDENCE_INCOMPLETE', 'Recovery facts are required');
            op = this.move(tx, op, 'RECONCILING', { dispatchToken: op.dispatchToken + 1 });
            const status = 'FAILED' as const;
            const next = this.move(tx, op, status, { reconciliationStatus: 'CONFIRMED_FAILED', completedAt: this.kernel.runtime.now() });
            tx.insert('operation_reconciliations', ReconciliationSchema.parse({ ...this.kernel.meta(), operationId: id, outcome: 'CONFIRMED_FAILED', basisEvidenceIds: [e.id], queriedAt: this.kernel.runtime.now(), detail: 'Evidence-based automatic local patch recovery; provider outcome remains unconfirmed' }));
            if (op.paid) this.budget.markUnknownIn(tx, next);
            return next;
        });
    }
    resolveManual(id: string, evidenceId: string, key: string): ExternalOperation {
        return this.kernel.command('operation-manual-resolution', key, { id: Id.parse(id), evidenceId: Id.parse(evidenceId) }, OperationSchema, tx => {
            let op = tx.get('external_operations', id);
            ensure(['UNKNOWN', 'MANUAL_REVIEW'].includes(op.status), 'NOT_UNKNOWN', 'Manual resolution requires an uncertain operation');
            const e = tx.get('evidence_records', evidenceId), checked = this.evidence.inspect(e);
            this.evidence.assertOwnership(tx, e);
            ensure(e.operationId === id && e.evidenceType === 'OPERATION_RECONCILIATION' && e.evidenceSource === 'HUMAN_CONFIRMATION' && checked.valid, 'HUMAN_CONFIRMATION_REQUIRED', 'Trusted scoped human reconciliation evidence required');
            const proof = z.object({ operationId: Id, provider: Text, requestFingerprint: z.string(), outcome: z.enum(['CONFIRMED_SUCCEEDED', 'CONFIRMED_FAILED', 'CONFIRMED_NOT_SENT']), detail: Text }).parse(checked.content);
            ensure(proof.operationId === id && proof.provider === op.provider && proof.requestFingerprint === op.requestFingerprint, 'RECONCILIATION_MISMATCH', 'Human proof does not identify this request');
            op = this.move(tx, op, 'RECONCILING', { dispatchToken: op.dispatchToken + 1 });
            const status = proof.outcome === 'CONFIRMED_SUCCEEDED' ? 'SUCCEEDED' : proof.outcome === 'CONFIRMED_FAILED' ? 'FAILED' : 'PREPARED';
            const next = this.move(tx, op, status, { reconciliationStatus: proof.outcome, completedAt: status === 'PREPARED' ? null : this.kernel.runtime.now() });
            tx.insert('operation_reconciliations', ReconciliationSchema.parse({ ...this.kernel.meta(), operationId: id, outcome: proof.outcome, basisEvidenceIds: [e.id], queriedAt: this.kernel.runtime.now(), detail: proof.detail }));
            if (status === 'PREPARED' && op.reservationId) {
                const r = tx.get('budget_reservations', op.reservationId);
                if (r.status === 'UNKNOWN')
                    tx.replace('budget_reservations', { ...r, status: 'HELD', rowVersion: r.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, r.rowVersion);
            }
            return next;
        });
    }
    cancelPrepared(id: string, key: string): ExternalOperation {
        const op = this.get(Id.parse(id));
        ensure(op.status === 'PREPARED' || op.status === 'CANCELLED', 'UNSAFE_CANCELLATION', 'Only prepared or already cancelled operations can be cancelled locally');
        ensure(op.dispatchCount === 0 || op.reconciliationStatus === 'CONFIRMED_NOT_SENT', 'UNSAFE_CANCELLATION', 'Prior dispatch must be confirmed not sent');
        const e = this.evidence.recorder('SYSTEM_VERIFICATION', 'operation-cancellation').record({ ...(op.attemptId !== undefined ? { attemptId: op.attemptId } : { projectId: op.projectId! }), operationId: op.id, evidenceType: 'OPERATION_RECONCILIATION', content: { operationId: op.id, requestFingerprint: op.requestFingerprint, outcome: 'CONFIRMED_NOT_SENT', basis: op.dispatchCount === 0 ? 'Durable dispatch count is zero' : 'Provider or human reconciliation confirmed not sent' } }, `${key}/proof`);
        const next = this.kernel.command('operation-cancel', key, { id, token: op.dispatchToken }, OperationSchema, tx => {
            const current = tx.get('external_operations', id);
            ensure(current.status === 'PREPARED' && current.dispatchToken === op.dispatchToken, 'STALE_OPERATION', 'Operation changed before cancellation');
            return this.move(tx, current, 'CANCELLED', { completedAt: this.kernel.runtime.now() });
        });
        if (next.reservationId)
            this.budget.releaseUnsent(next.id, e.id, `${key}/release`);
        return this.get(id);
    }
    get(id: string) { return this.kernel.store.atomic(tx => tx.get('external_operations', Id.parse(id))); }
    list(attemptId?: string) { return this.kernel.store.atomic(tx => tx.list('external_operations').filter(o => !attemptId || o.attemptId === attemptId)); }
}

