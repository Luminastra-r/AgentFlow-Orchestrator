import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { Hash, Id, Key, TaskCostPolicy, Text, Utc, type Task } from '../../domain/models.js';
import { defaultRetry } from '../../domain/event/engine.js';
import type { BudgetService } from '../execution/budget.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EventEngine } from '../events/engine.js';
import type { HumanActionService } from './coordination.js';
import {
  PriceWindowPolicyInputSchema, PriceWindowService, currentSegment, estimateUnits, evaluateTier, nextOffPeak, nextTransition,
  type PriceTier, type PriceWindowPolicy,
} from '../pricing/price-windows.js';

export const CostStrategySchema = TaskCostPolicy;
export type CostStrategy = z.infer<typeof CostStrategySchema>;
export const CostDecisionType = z.enum(['START_NOW', 'DEFER_UNTIL', 'WAIT_FOR_VERIFIED_PRICE', 'BLOCKED_BY_BUDGET', 'HUMAN_APPROVAL_REQUIRED']);
export type CostDecisionType = z.infer<typeof CostDecisionType>;
export const CostDecisionSchema = z.strictObject({
  decisionId: Id, projectId: Id, planVersionId: Id, taskId: Id, taskKey: Key, strategy: CostStrategySchema, type: CostDecisionType,
  tier: z.enum(['PEAK', 'OFF_PEAK', 'UNKNOWN']), reason: Text, policyId: Key.nullable(), policyHash: Hash.nullable(),
  priceSnapshotId: Id.nullable(), sourceReference: Text.nullable(), nextReviewAt: Utc.nullable(), decidedAt: Utc,
  estimatedCostUnits: z.number().int().nonnegative().safe().nullable(), budgetAccountIds: z.array(Id),
  authorizationReference: Text.nullable(), via: z.enum(['POLICY', 'URGENT_AUTHORIZED', 'DEADLINE', 'CONSERVATIVE']),
  facts: z.unknown(), idempotencyKey: Text,
});
export type CostDecision = z.infer<typeof CostDecisionSchema>;
export const CostSchedulingConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  policy: PriceWindowPolicyInputSchema,
  defaultStrategy: CostStrategySchema.default('IMMEDIATE'),
  urgentTaskKeys: z.array(Key).max(100).default([]),
  urgentAuthorizationReference: Text.nullable().default(null),
  modelProfileId: Text.nullable().default(null),
  estimatedInputTokens: z.number().int().positive().max(1000000).default(2000),
  estimatedOutputTokens: z.number().int().positive().max(1000000).default(200),
  reviewIntervalMs: z.number().int().min(60000).max(86400000).default(3600000),
});
export type CostSchedulingConfig = z.infer<typeof CostSchedulingConfigSchema>;
export interface CostSchedulingDeps {
  readonly kernel: ExecutionKernel; readonly budget: BudgetService; readonly engine: EventEngine;
  readonly humanActions: HumanActionService; readonly budgetAccountIds: readonly string[]; readonly projectId: string;
  readonly config: CostSchedulingConfig;
}
export interface CostGateInput { readonly nowMs: number; readonly roleRoutingAvailable: boolean }
export interface CostGate { readonly action: 'START' | 'HOLD'; readonly decision: CostDecision | null }
export interface CostSchedulingStatus {
  readonly policyId: string; readonly policyHash: string; readonly tier: PriceTier;
  readonly currentSegment: { tier: PriceTier; start: string; end: string };
  readonly nextTransitionAt: string | null; readonly nextOffPeakAt: string | null;
  readonly deferredTaskIds: readonly string[]; readonly decisions: readonly CostDecision[];
}
function receipts(db: DatabaseSync | undefined, pattern: string): readonly { key: string; result: unknown }[] {
  if (!db) return [];
  return (db.prepare('SELECT key,result FROM command_receipts WHERE key LIKE ? ORDER BY rowid').all(pattern) as { key: string; result: string }[])
    .map(row => ({ key: row.key, result: JSON.parse(row.result) as unknown }));
}

/** Deterministic cost window evaluator over a trusted policy, existing budget
 * accounts and the existing PricingSnapshot/Gateway billing path. It never
 * edits budgets, roles or model routes. */
export class CostSchedulingService {
  readonly policy: PriceWindowPolicy;
  private readonly windows: PriceWindowService;
  private readonly snoozes = new Map<string, number>();
  constructor(private readonly deps: CostSchedulingDeps) {
    this.windows = new PriceWindowService({ kernel: deps.kernel, budget: deps.budget });
    this.policy = this.windows.commit(deps.config.policy);
  }
  private db(): DatabaseSync | undefined { return this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined; }
  private strategy(task: Task): { strategy: CostStrategy; urgent: boolean; reference: string | null } {
    const strategy = task.spec.costPolicy ?? this.deps.config.defaultStrategy;
    if (this.deps.config.urgentTaskKeys.includes(task.spec.key)) {
      const reference = this.deps.config.urgentAuthorizationReference;
      return reference ? { strategy: 'IMMEDIATE', urgent: true, reference } : { strategy: 'DISCOUNT_REQUIRED', urgent: false, reference: null };
    }
    return { strategy, urgent: false, reference: null };
  }
  private estimate(task: Task, tier: PriceTier): number | null {
    const usage = { inputTokens: this.deps.config.estimatedInputTokens, outputTokens: this.deps.config.estimatedOutputTokens, cachedTokens: 0 };
    try {
      return estimateUnits(this.policy, tier === 'OFF_PEAK' ? 'OFF_PEAK' : 'PEAK', usage);
    } catch { void task; return null; }
  }
  private budgetBlocked(task: Task, estimate: number | null): string | null {
    if (estimate === null) return 'ESTIMATE_UNAVAILABLE';
    for (const accountId of this.deps.budgetAccountIds) {
      try {
        const balance = this.deps.budget.balance(accountId);
        if (balance.blocked) return `BLOCKED:${accountId}`;
        if (estimate > balance.available) return `INSUFFICIENT:${accountId}`;
      } catch { return `MISSING:${accountId}`; }
    }
    void task; return null;
  }
  private existingSnapshot(): string | null {
    try { return this.deps.budget.pricing(this.policy.providerId, this.policy.modelId).id; } catch { return null; }
  }
  evaluate(task: Task, nowMs: number, roleRoutingAvailable = true): CostDecision {
    const { strategy, urgent, reference } = this.strategy(task);
    const tierInfo = evaluateTier(this.policy, nowMs), tier = tierInfo.tier;
    const fresh = this.windows.fresh(this.policy, nowMs);
    const snapshot = fresh ? this.windows.ensureSnapshot(this.policy, nowMs) : null;
    const priceSnapshotId = snapshot?.id ?? (strategy === 'IMMEDIATE' || urgent ? this.existingSnapshot() : null);
    const estimate = this.estimate(task, tier);
    const budgetReason = this.budgetBlocked(task, estimate);
    const base = {
      projectId: task.projectId, planVersionId: task.planVersionId, taskId: task.id, taskKey: task.spec.key,
      strategy, tier, policyId: this.policy.policyId, policyHash: this.policy.policyHash, priceSnapshotId,
      sourceReference: this.policy.sourceReference, estimatedCostUnits: estimate, budgetAccountIds: [...this.deps.budgetAccountIds],
      authorizationReference: reference, facts: { tierReason: tierInfo.reason, fresh, urgent, costDeadlineAt: task.spec.costDeadlineAt ?? null },
    };
    const now = new Date(nowMs).toISOString();
    if (!roleRoutingAvailable) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'HUMAN_APPROVAL_REQUIRED', reason: 'Approved role routing or model profile is unavailable', nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
    if (budgetReason) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'BLOCKED_BY_BUDGET', reason: `Budget cannot authorize the estimated cost (${budgetReason})`, nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
    if (strategy === 'IMMEDIATE' || urgent) {
      const reason = urgent ? `Urgent execution authorized by ${reference}` : 'Immediate execution policy';
      return { ...base, decisionId: this.deps.kernel.runtime.id(), type: priceSnapshotId ? 'START_NOW' : 'WAIT_FOR_VERIFIED_PRICE', reason: priceSnapshotId ? reason : 'No verified or configured price is available for a budgeted paid invocation', nextReviewAt: null, decidedAt: now, via: urgent ? 'URGENT_AUTHORIZED' : 'POLICY', idempotencyKey: '' };
    }
    const deadline = task.spec.costDeadlineAt ? Date.parse(task.spec.costDeadlineAt) : null;
    const next = fresh ? nextOffPeak(this.policy, nowMs) : null;
    if (tier === 'UNKNOWN') return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'WAIT_FOR_VERIFIED_PRICE', reason: `The current tier cannot be proven from the approved calendar (${tierInfo.reason})`, nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
    if (strategy === 'DISCOUNT_PREFERRED') {
      if (tier === 'OFF_PEAK' && fresh && priceSnapshotId) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'START_NOW', reason: 'Current time is a verified discount window', nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
      if (!fresh || !priceSnapshotId) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'WAIT_FOR_VERIFIED_PRICE', reason: 'No verified low-price window or usable price snapshot', nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
      if (deadline !== null && next !== null && Date.parse(next) > deadline) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'START_NOW', reason: 'Approved deadline is earlier than the next discount window', nextReviewAt: null, decidedAt: now, via: 'DEADLINE', idempotencyKey: '' };
      if (next) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'DEFER_UNTIL', reason: 'Prefer the next verified discount window', nextReviewAt: next, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
      return { ...base, decisionId: this.deps.kernel.runtime.id(), type: deadline !== null ? 'START_NOW' : 'WAIT_FOR_VERIFIED_PRICE', reason: deadline !== null ? 'Deadline requires immediate execution; no discount window qualifies' : 'No provable discount window in the review horizon', nextReviewAt: null, decidedAt: now, via: deadline !== null ? 'DEADLINE' : 'POLICY', idempotencyKey: '' };
    }
    // DISCOUNT_REQUIRED
    if (!fresh) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'WAIT_FOR_VERIFIED_PRICE', reason: `Discount-required policy is not currently provable (${tierInfo.reason})`, nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
    if (tier === 'OFF_PEAK') return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'START_NOW', reason: 'Verified discount window', nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
    if (!next) return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'WAIT_FOR_VERIFIED_PRICE', reason: 'No provable discount window within the review horizon', nextReviewAt: null, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
    return { ...base, decisionId: this.deps.kernel.runtime.id(), type: 'DEFER_UNTIL', reason: 'Discount-required policy waits for the next verified window', nextReviewAt: next, decidedAt: now, via: 'POLICY', idempotencyKey: '' };
  }
  gate(task: Task, input: CostGateInput): CostGate {
    const snooze = this.snoozes.get(task.id);
    if (snooze && snooze > input.nowMs) return { action: 'HOLD', decision: null };
    const decision = this.record(task, this.evaluate(task, input.nowMs, input.roleRoutingAvailable));
    if (decision.type === 'START_NOW') { this.snoozes.delete(task.id); return { action: 'START', decision }; }
    const retryAt = decision.type === 'DEFER_UNTIL' && decision.nextReviewAt ? Date.parse(decision.nextReviewAt) : input.nowMs + this.deps.config.reviewIntervalMs;
    this.snooze(task.id, retryAt);
    return { action: 'HOLD', decision };
  }
  private snooze(taskId: string, untilMs: number): void { this.snoozes.set(taskId, untilMs); }
  private record(task: Task, decision: CostDecision): CostDecision {
    const fingerprint = this.deps.kernel.runtime.hash({ type: decision.type, strategy: decision.strategy, tier: decision.tier, nextReviewAt: decision.nextReviewAt, policyHash: decision.policyHash, reason: decision.reason, urgent: decision.via === 'URGENT_AUTHORIZED' });
    const key = `auto/cost-decision/${task.planVersionId}/${task.id}/${fingerprint}`;
    const content = CostDecisionSchema.parse({ ...decision, idempotencyKey: key });
    const stored = this.deps.kernel.command('cost-decision', key, { taskId: task.id, planVersionId: task.planVersionId, type: decision.type }, CostDecisionSchema, () => content);
    if (stored.type === 'DEFER_UNTIL' && stored.nextReviewAt) {
      try {
        this.deps.engine.createTimer({
          timerType: 'scheduled_wakeup', dueAt: stored.nextReviewAt, dedupeKey: key, projectId: task.projectId, runId: task.runId, planVersionId: task.planVersionId,
          aggregateType: 'task', aggregateId: task.id, payload: { taskKey: task.spec.key, decisionId: stored.decisionId, decisionType: stored.type }, retry: defaultRetry,
        });
      } catch { /* an equivalent window timer already exists */ }
    }
    if (stored.type === 'HUMAN_APPROVAL_REQUIRED' || stored.type === 'BLOCKED_BY_BUDGET' || stored.type === 'WAIT_FOR_VERIFIED_PRICE') {
      const events = this.deps.kernel.store.atomic(tx => tx.repositories.events.list(task.id)), trigger = events.at(-1)?.id ?? stored.decisionId;
      const requestId = this.deps.humanActions.requestId(task.projectId, task.id, trigger, `COST_${stored.type}`, 0);
      try {
        this.deps.humanActions.request({
          requestId, projectId: task.projectId, planVersionId: task.planVersionId, taskId: task.id, attemptId: null, triggerEventId: trigger,
          problem: stored.type === 'BLOCKED_BY_BUDGET' ? `Budget blocked ${task.spec.key}` : stored.type === 'HUMAN_APPROVAL_REQUIRED' ? `Cost authorization required for ${task.spec.key}` : `Verified price required for ${task.spec.key}`,
          facts: { type: stored.type, tier: stored.tier, reason: stored.reason, policyId: stored.policyId, policyHash: stored.policyHash, estimatedCostUnits: stored.estimatedCostUnits },
          attemptedActions: ['Cost window evaluated; no paid Operation was dispatched'],
          blockedReason: stored.reason, requiredDecision: stored.type === 'BLOCKED_BY_BUDGET' ? 'INCREASE_BUDGET_OR_REDUCE_SCOPE' : stored.type === 'HUMAN_APPROVAL_REQUIRED' ? 'AUTHORIZE_COST_EXECUTION' : 'PROVIDE_VERIFIED_PRICE',
          options: stored.type === 'BLOCKED_BY_BUDGET' ? [{ option: 'PROVIDE_BUDGET', description: 'Authorize additional budget through the existing trusted budget process' }, { option: 'REDUCE_SCOPE', description: 'Reduce the Task scope' }] : [{ option: 'PROVIDE_VERIFIED_PRICE', description: 'Import a verified price window policy' }, { option: 'REJECTED', description: 'Keep the Task waiting' }],
          budgetImpact: 'No budget was changed; the existing accounts remain the only authority', evidenceReferences: [],
        }, `auto/human-action/${requestId}`);
      } catch { /* the request already exists for this decision */ }
    }
    return stored;
  }
  decisions(projectId?: string): readonly CostDecision[] {
    return receipts(this.db(), 'auto/cost-decision/%').map(row => CostDecisionSchema.safeParse(row.result)).filter(parsed => parsed.success).map(parsed => parsed.data)
      .filter(decision => !projectId || decision.projectId === projectId);
  }
  latestByTask(): ReadonlyMap<string, CostDecision> {
    const map = new Map<string, CostDecision>();
    for (const decision of this.decisions()) map.set(decision.taskId, decision);
    return map;
  }
  deferredTaskIds(nowMs: number): readonly string[] {
    const latest = this.latestByTask(), result: string[] = [];
    for (const [taskId, decision] of latest) {
      if (['DEFER_UNTIL', 'WAIT_FOR_VERIFIED_PRICE', 'HUMAN_APPROVAL_REQUIRED', 'BLOCKED_BY_BUDGET'].includes(decision.type) && (!decision.nextReviewAt || Date.parse(decision.nextReviewAt) > nowMs)) result.push(taskId);
    }
    return result;
  }
  status(nowMs: number): CostSchedulingStatus {
    const segment = currentSegment(this.policy, nowMs);
    return {
      policyId: this.policy.policyId, policyHash: this.policy.policyHash, tier: evaluateTier(this.policy, nowMs).tier, currentSegment: segment,
      nextTransitionAt: nextTransition(this.policy, nowMs), nextOffPeakAt: nextOffPeak(this.policy, nowMs),
      deferredTaskIds: this.deferredTaskIds(nowMs), decisions: this.decisions(this.deps.projectId),
    };
  }
  rates(tier: PriceTier) { return tier === 'OFF_PEAK' ? this.policy.rates.offPeak : this.policy.rates.peak; }
}
