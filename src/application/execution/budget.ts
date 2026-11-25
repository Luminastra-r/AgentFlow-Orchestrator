import { z } from 'zod';
import { Id, Text } from '../../domain/models.js';
import { AccountSchema, PricingSchema, ReservationSchema, UsageSchema, BudgetAdjustmentSchema, type BudgetAccount, type BudgetReservation, type ExternalOperation, type Usage } from '../../domain/execution/models.js';
import { priceUsage, safeUnits } from '../../domain/execution/state-machines.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import type { ExecutionKernel } from './kernel.js';
import type { EvidenceService } from './evidence.js';
const ReserveResult = z.discriminatedUnion('allowed', [z.strictObject({ allowed: z.literal(true), reservation: ReservationSchema }), z.strictObject({ allowed: z.literal(false), reason: Text })]);
import { operationRoleId } from './role-attribution.js';
export class BudgetService {
    constructor(readonly kernel: ExecutionKernel, readonly evidence: EvidenceService) { }
    createPricing(input: Omit<z.infer<typeof PricingSchema>, 'id' | 'rowVersion' | 'createdAt' | 'updatedAt'>, key: string) {
        const parsed = PricingSchema.omit({ id: true, rowVersion: true, createdAt: true, updatedAt: true }).parse({ ...input, verification: input.verification ?? 'UNVERIFIED', pricingSource: input.pricingSource ?? 'USER_CONFIG_UNVERIFIED' });
        ensure(!parsed.effectiveTo || parsed.effectiveTo > parsed.effectiveAt, 'INVALID_PRICING_INTERVAL', 'Price expiry must follow effective time');
        return this.kernel.command('pricing', key, parsed, PricingSchema, tx => { const p = PricingSchema.parse({ ...this.kernel.meta(), ...parsed }); tx.insert('pricing_snapshots', p); return p; });
    }
    pricing(provider: string, modelId: string) {
        return this.kernel.store.atomic(tx => {
            const prices = tx.list('pricing_snapshots').filter(p => p.provider === provider && p.modelId === modelId && p.effectiveAt <= this.kernel.runtime.now() && (!p.effectiveTo || p.effectiveTo > this.kernel.runtime.now())).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt));
            const price = prices.at(-1);
            ensure(price, 'PRICING_REQUIRED', 'No effective configured price');
            return price;
        });
    }
    createAccount(input: Omit<BudgetAccount, 'id' | 'rowVersion' | 'createdAt' | 'updatedAt'>, key: string) {
        const parsed = AccountSchema.omit({ id: true, rowVersion: true, createdAt: true, updatedAt: true }).parse(input);
        return this.kernel.command('account', key, parsed, AccountSchema, tx => {
            tx.repositories.projects.get(parsed.projectId);
            if (parsed.scope === 'PROJECT')
                ensure(parsed.scopeId === parsed.projectId && !parsed.parentId, 'INVALID_BUDGET_SCOPE', 'Project budget must be its own root');
            if (parsed.parentId) {
                const parent = tx.get('budget_accounts', parsed.parentId);
                ensure(parent.projectId === parsed.projectId && parent.currency === parsed.currency && parent.unitsPerCurrency === parsed.unitsPerCurrency, 'INVALID_BUDGET_PARENT', 'Parent budget scope or unit mismatch');
            }
            if (parsed.scope === 'TASK')
                ensure(tx.repositories.tasks.get(parsed.scopeId).projectId === parsed.projectId, 'INVALID_BUDGET_SCOPE', 'Task budget project mismatch');
            if (parsed.scope === 'PLAN_VERSION') {
                const v = tx.repositories.versions.get(parsed.scopeId);
                ensure(tx.repositories.plans.get(v.planId).projectId === parsed.projectId, 'INVALID_BUDGET_SCOPE', 'Plan budget project mismatch');
            }
            if (parsed.scope === 'ATTEMPT')
                ensure(tx.get('task_attempts', parsed.scopeId).projectId === parsed.projectId, 'INVALID_BUDGET_SCOPE', 'Attempt budget project mismatch');
            const a = AccountSchema.parse({ ...this.kernel.meta(), ...parsed });
            tx.insert('budget_accounts', a);
            return a;
        });
    }
    balanceIn(tx: ExecutionTransaction, account: BudgetAccount) {
        const reservations = tx.list('budget_reservations').filter(r => r.accountIds.includes(account.id));
        const adjustments=tx.list('budget_adjustments').filter(a=>reservations.some(r=>r.id===a.reservationId));
        const spent = safeUnits(reservations.reduce((s, r) => s + BigInt(r.actualCost ?? 0), 0n)+adjustments.reduce((s,a)=>s+BigInt(a.delta),0n));
        const corrected=(r:BudgetReservation)=>r.actualCost===null?null:BigInt(r.actualCost)+adjustments.filter(a=>a.reservationId===r.id).reduce((s,a)=>s+BigInt(a.delta),0n);
        const held = safeUnits(reservations.filter(r => r.status !== 'SETTLED').reduce((s, r) => s + BigInt(r.amount), 0n));
        const unknown = reservations.filter(r => r.status === 'UNKNOWN').length;
        const remaining = BigInt(account.hardLimit) - BigInt(spent) - BigInt(held);
        return { accountId: account.id, currency: account.currency, unitsPerCurrency: account.unitsPerCurrency, hardLimit: account.hardLimit, spent, held, unknown,
            available: remaining > 0n ? safeUnits(remaining) : 0, overrun: remaining < 0n ? safeUnits(-remaining) : 0,
            reservationOverruns: reservations.filter(r => corrected(r)!==null && corrected(r)!>BigInt(r.amount)).length,
            blocked: remaining <= 0n || reservations.some(r => corrected(r)!==null && corrected(r)!>BigInt(r.amount)) || (unknown > 0 && account.unknownCostPolicy === 'BLOCK_NEW') };
    }
    balance(id: string) { return this.kernel.store.atomic(tx => this.balanceIn(tx, tx.get('budget_accounts', Id.parse(id)))); }
    adjust(reservationId:string,expectedCost:number,actualCost:number,sourceEvidenceId:string,reason:string,key:string){
        const input={reservationId:Id.parse(reservationId),expectedCost:z.number().int().nonnegative().safe().parse(expectedCost),actualCost:z.number().int().nonnegative().safe().parse(actualCost),sourceEvidenceId:Id.parse(sourceEvidenceId),reason:Text.parse(reason)};
        return this.kernel.command('budget-adjust',key,input,BudgetAdjustmentSchema,tx=>{
            const r=tx.get('budget_reservations',reservationId),op=tx.get('external_operations',r.operationId),e=tx.get('evidence_records',sourceEvidenceId),checked=this.evidence.inspect(e);
            this.evidence.assertOwnership(tx,e);
            ensure(r.status==='SETTLED'&&r.actualCost!==null,'UNSETTLED_COST','Settle unknown usage before adjusting');
            ensure(checked.valid&&e.operationId===op.id&&e.evidenceType==='BUDGET_ADJUSTMENT'&&['HUMAN_CONFIRMATION','PROVIDER_CONFIRMATION'].includes(e.evidenceSource),'UNTRUSTED_ADJUSTMENT','Trusted adjustment evidence required');
            const proof=z.object({reservationId:Id,actualCost:z.number().int().nonnegative().safe(),currency:Text,reason:Text}).parse(checked.content);
            ensure(proof.reservationId===r.id&&proof.actualCost===actualCost&&proof.currency===r.currency&&proof.reason===reason,'ADJUSTMENT_MISMATCH','Adjustment proof mismatch');
            const current=BigInt(r.actualCost)+tx.list('budget_adjustments').filter(a=>a.reservationId===r.id).reduce((sum,a)=>sum+BigInt(a.delta),0n);
            ensure(current===BigInt(expectedCost),'ADJUSTMENT_CONFLICT','Cost changed; inspect prior adjustments');
            const record=BudgetAdjustmentSchema.parse({...this.kernel.meta(),reservationId:r.id,operationId:op.id,delta:Number(BigInt(actualCost)-current),sourceEvidenceId,reason,currency:r.currency});
            tx.insert('budget_adjustments',record);this.emitForOperation(tx,op,'budget.adjusted',record.id,'budget','ADJUSTED','Append-only cost correction');return record;
        });
    }
    /** Planning operations have no Attempt; their events use the project
     * aggregate instead of inventing a Task. */
    private emitForOperation(tx: ExecutionTransaction, op: ExternalOperation, type: string, entityId: string, entityType: string, status: string, detail: string): void {
        if (op.attemptId !== undefined)
            this.kernel.emit(tx, tx.get('task_attempts', op.attemptId), type, entityId, entityType, status, detail);
        else
            this.kernel.emitProject(tx, op.projectId!, type, entityId, entityType, status, detail);
    }
    private accountsFor(tx: ExecutionTransaction, op: ExternalOperation): BudgetAccount[] {
        const attempt = op.attemptId !== undefined ? tx.get('task_attempts', op.attemptId) : undefined;
        const projectId = attempt?.projectId ?? op.projectId!;
        const price = tx.get('pricing_snapshots', op.pricingSnapshotId ?? '');
        const all = tx.list('budget_accounts').filter(b => b.projectId === projectId && b.currency === price.currency);
        const scope: Partial<Record<BudgetAccount['scope'], string>> = attempt
            ? { PROJECT: attempt.projectId, PLAN_VERSION: attempt.planVersionId, TASK: attempt.taskId, ATTEMPT: attempt.id, ROLE: operationRoleId(op, attempt), MODEL: `${op.provider}/${op.modelId}` }
            : { PROJECT: projectId, ROLE: operationRoleId(op), MODEL: `${op.provider}/${op.modelId}` };
        const result = new Map(all.filter(b => scope[b.scope] !== undefined && b.scopeId === scope[b.scope]).map(b => [b.id, b]));
        for (const b of [...result.values()]) {
            let current = b;
            const visited = new Set<string>();
            while (current.parentId) {
                ensure(!visited.has(current.id), 'BUDGET_CYCLE', 'Budget parent cycle');
                visited.add(current.id);
                const parent = tx.get('budget_accounts', current.parentId);
                ensure(parent.projectId === projectId && parent.currency === price.currency, 'INVALID_BUDGET_PARENT', 'Invalid parent');
                result.set(parent.id, parent);
                current = parent;
            }
        }
        ensure([...result.values()].some(b => b.scope === 'PROJECT'), 'PROJECT_BUDGET_REQUIRED', 'Paid operations require a project budget');
        ensure([...result.values()].every(b => b.unitsPerCurrency === price.unitsPerCurrency), 'CURRENCY_UNIT_MISMATCH', 'Budget/price precision mismatch');
        return [...result.values()];
    }
    reserve(operationId: string, estimate: Usage, key: string) {
        const input = { operationId: Id.parse(operationId), estimate: UsageSchema.parse(estimate) };
        return this.kernel.command('reserve', key, input, ReserveResult, tx => {
            const op = tx.get('external_operations', operationId);
            const attempt = op.attemptId !== undefined ? tx.get('task_attempts', op.attemptId) : undefined;
            if (attempt) {
                this.kernel.assertActive(tx, attempt);
                ensure(['PREPARING', 'DISPATCHING', 'RUNNING'].includes(attempt.status), 'ATTEMPT_NOT_EXECUTING', 'Attempt cannot reserve paid work');
            }
            ensure(op.paid && op.status === 'PREPARED' && op.pricingSnapshotId, 'INVALID_RESERVATION', 'Reserve only prepared paid operation');
            const price = tx.get('pricing_snapshots', op.pricingSnapshotId), amount = priceUsage(price, input.estimate), accounts = this.accountsFor(tx, op);
            if (op.reservationId) {
                const prior = tx.get('budget_reservations', op.reservationId);
                if (prior.status !== 'SETTLED') {
                    ensure(prior.amount === amount, 'IDEMPOTENCY_CONFLICT', 'Operation already has a different reservation');
                    return { allowed: true as const, reservation: prior };
                }
            }
            for (const a of accounts) {
                const b = this.balanceIn(tx, a);
                if (b.blocked || BigInt(b.held) + BigInt(amount) > BigInt(a.reservationLimit) || amount > b.available) {
                    this.emitForOperation(tx, op, 'budget.exceeded', a.id, 'budget', 'REJECTED', 'Reservation violates hard/reservation/unknown-cost limit');
                    return { allowed: false as const, reason: `Budget ${a.id} rejected reservation` };
                }
            }
            const now = this.kernel.runtime.now(), r = ReservationSchema.parse({ ...this.kernel.meta(), operationId: op.id, accountIds: accounts.map(a => a.id), amount, actualCost: null, status: 'HELD', currency: price.currency, pricingSnapshotId: price.id, round: tx.list('budget_reservations').filter(r => r.operationId === op.id).length + 1 });
            tx.insert('budget_reservations', r);
            tx.replace('external_operations', { ...op, reservationId: r.id, rowVersion: op.rowVersion + 1, updatedAt: now }, op.rowVersion);
            tx.insert('budget_ledger_entries', { ...this.kernel.meta(), reservationId: r.id, projectId: attempt?.projectId ?? op.projectId!, ...(attempt ? { taskId: attempt.taskId, attemptId: attempt.id } : {}), operationId: op.id, ...(op.executionRoleId ? {roleId: op.executionRoleId} : attempt ? {roleId: attempt.assignedRole} : {}), modelProvider: price.provider, modelId: price.modelId,
                ...input.estimate, estimatedCost: amount, actualCost: null, currency: price.currency, pricingSnapshotId: price.id, usageStatus: 'ESTIMATED', kind: 'RESERVE', sourceEvidenceId: null });
            for (const a of accounts) {
                const after = this.balanceIn(tx, a), afterUnits = BigInt(after.spent) + BigInt(after.held), before = afterUnits - BigInt(amount), threshold = BigInt(a.hardLimit) * BigInt(a.warningThresholdBps);
                if (before * 10000n < threshold && afterUnits * 10000n >= threshold)
                    this.emitForOperation(tx, op, 'budget.warning', a.id, 'budget', 'WARNING', 'Warning threshold reached');
            }
            return { allowed: true as const, reservation: r };
        });
    }
    markUnknownIn(tx: ExecutionTransaction, op: ExternalOperation): void {
        if (!op.reservationId)
            return;
        const r = tx.get('budget_reservations', op.reservationId);
        if (r.status === 'UNKNOWN' || r.status === 'SETTLED')
            return;
        tx.replace('budget_reservations', { ...r, status: 'UNKNOWN', rowVersion: r.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, r.rowVersion);
        this.emitForOperation(tx, op, 'budget.unknown', r.id, 'budget', 'UNKNOWN', 'Usage or external result is not settled; reservation retained');
        if (tx.list('budget_ledger_entries').some(l => l.reservationId === r.id && l.kind === 'UNKNOWN'))
            return;
        const attempt = op.attemptId !== undefined ? tx.get('task_attempts', op.attemptId) : undefined, p = tx.get('pricing_snapshots', r.pricingSnapshotId);
        tx.insert('budget_ledger_entries', { ...this.kernel.meta(), reservationId: r.id, projectId: attempt?.projectId ?? op.projectId!, ...(attempt ? { taskId: attempt.taskId, attemptId: attempt.id } : {}), operationId: op.id, ...(op.executionRoleId ? {roleId: op.executionRoleId} : attempt ? {roleId: attempt.assignedRole} : {}), modelProvider: p.provider, modelId: p.modelId,
            inputTokens: null, outputTokens: null, cachedTokens: null, estimatedCost: r.amount, actualCost: null, currency: p.currency, pricingSnapshotId: p.id, usageStatus: 'UNKNOWN', kind: 'UNKNOWN', sourceEvidenceId: null });
    }
    settle(reservationId: string, usage: Usage, sourceEvidenceId: string, key: string): BudgetReservation {
        const input = { reservationId: Id.parse(reservationId), usage: UsageSchema.parse(usage), sourceEvidenceId: Id.parse(sourceEvidenceId) };
        return this.kernel.command('settle', key, input, ReservationSchema, tx => {
            const r = tx.get('budget_reservations', reservationId), op = tx.get('external_operations', r.operationId), a = op.attemptId !== undefined ? tx.get('task_attempts', op.attemptId) : undefined, p = tx.get('pricing_snapshots', r.pricingSnapshotId);
            const e = tx.get('evidence_records', sourceEvidenceId), inspection = this.evidence.inspect(e);
            this.evidence.assertOwnership(tx, e);
            ensure(e.operationId === op.id && e.evidenceType === 'MODEL_USAGE_RECORD' && ['PROVIDER_CONFIRMATION', 'RUNTIME_OBSERVATION', 'HUMAN_CONFIRMATION'].includes(e.evidenceSource) && inspection.valid, 'UNTRUSTED_USAGE', 'Usage must come from trusted matching evidence');
            const body = z.object({ usage: UsageSchema, provider: Text, modelId: Text, reservationId: Id }).parse(inspection.content);
            ensure(body.reservationId === r.id && this.kernel.runtime.hash(body.usage) === this.kernel.runtime.hash(input.usage) && body.provider === op.provider && body.modelId === op.modelId, 'USAGE_MISMATCH', 'Usage evidence mismatch');
            const actualCost = priceUsage(p, input.usage);
            if (r.status === 'SETTLED') {
                const prior = tx.list('budget_ledger_entries').find(l => l.reservationId === r.id && l.kind === 'SETTLE');
                ensure(r.actualCost === actualCost && prior && prior.inputTokens === input.usage.inputTokens && prior.outputTokens === input.usage.outputTokens && prior.cachedTokens === input.usage.cachedTokens, 'SETTLEMENT_CONFLICT', 'Reservation already settled differently');
                return r;
            }
            const next: BudgetReservation = { ...r, status: 'SETTLED', actualCost, rowVersion: r.rowVersion + 1, updatedAt: this.kernel.runtime.now() };
            tx.replace('budget_reservations', next, r.rowVersion);
            tx.insert('budget_ledger_entries', { ...this.kernel.meta(), reservationId: r.id, projectId: a?.projectId ?? op.projectId!, ...(a ? { taskId: a.taskId, attemptId: a.id } : {}), operationId: op.id, ...(op.executionRoleId ? {roleId: op.executionRoleId} : a ? {roleId: a.assignedRole} : {}), modelProvider: p.provider, modelId: p.modelId, ...input.usage,
                estimatedCost: r.amount, actualCost, currency: p.currency, pricingSnapshotId: p.id, usageStatus: 'CONFIRMED', kind: 'SETTLE', sourceEvidenceId: e.id });
            for (const id of r.accountIds) {
                const account = tx.get('budget_accounts', id), balance = this.balanceIn(tx, account);
                if (balance.overrun || actualCost > r.amount)
                    this.emitForOperation(tx, op, 'budget.exceeded', id, 'budget', 'OVERRUN', 'Actual cost exceeded reserved or available budget; further paid calls blocked');
                const after = BigInt(balance.spent) + BigInt(balance.held), before = after - BigInt(actualCost) + BigInt(r.amount), threshold = BigInt(account.hardLimit) * BigInt(account.warningThresholdBps);
                if (before * 10000n < threshold && after * 10000n >= threshold)
                    this.emitForOperation(tx, op, 'budget.warning', id, 'budget', 'WARNING', 'Settlement crossed warning threshold');
            }
            return next;
        });
    }
    ledger() { return this.kernel.store.atomic(tx => tx.list('budget_ledger_entries')); }
    releaseUnsent(operationId: string, sourceEvidenceId: string, key: string): BudgetReservation {
        return this.kernel.command('release-unsent', key, { operationId: Id.parse(operationId), sourceEvidenceId: Id.parse(sourceEvidenceId) }, ReservationSchema, tx => {
            const op = tx.get('external_operations', operationId);
            ensure(op.status === 'CANCELLED' && op.reservationId, 'UNSAFE_RELEASE', 'Only a cancelled unsent operation can release a reservation');
            const e = tx.get('evidence_records', sourceEvidenceId), checked = this.evidence.inspect(e);
            this.evidence.assertOwnership(tx, e);
            const proof = z.object({ operationId: Id, requestFingerprint: Text, outcome: z.literal('CONFIRMED_NOT_SENT') }).parse(checked.content);
            ensure(checked.valid && e.evidenceType === 'OPERATION_RECONCILIATION' && e.operationId === op.id && ['SYSTEM_VERIFICATION', 'PROVIDER_CONFIRMATION', 'HUMAN_CONFIRMATION'].includes(e.evidenceSource) && proof.operationId === op.id && proof.requestFingerprint === op.requestFingerprint, 'UNSAFE_RELEASE', 'Trusted matching no-send proof required');
            const r = tx.get('budget_reservations', op.reservationId);
            if (r.status === 'SETTLED') {
                ensure(r.actualCost === 0, 'SETTLEMENT_CONFLICT', 'Already settled with a charge');
                return r;
            }
            const a = op.attemptId !== undefined ? tx.get('task_attempts', op.attemptId) : undefined, price = tx.get('pricing_snapshots', r.pricingSnapshotId), next: BudgetReservation = { ...r, status: 'SETTLED', actualCost: 0, rowVersion: r.rowVersion + 1, updatedAt: this.kernel.runtime.now() };
            tx.replace('budget_reservations', next, r.rowVersion);
            tx.insert('budget_ledger_entries', { ...this.kernel.meta(), reservationId: r.id, projectId: a?.projectId ?? op.projectId!, ...(a ? { taskId: a.taskId, attemptId: a.id } : {}), operationId: op.id, ...(op.executionRoleId ? {roleId: op.executionRoleId} : a ? {roleId: a.assignedRole} : {}), modelProvider: price.provider, modelId: price.modelId, inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCost: r.amount, actualCost: 0, currency: r.currency, pricingSnapshotId: price.id, usageStatus: 'CONFIRMED', kind: 'SETTLE', sourceEvidenceId: e.id });
            return next;
        });
    }
    unresolved() { return this.kernel.store.atomic(tx => tx.list('budget_reservations').filter(r => r.status !== 'SETTLED')); }
}

