import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { Id, Text } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { Core as CoreValue } from '../core.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { BudgetService } from '../execution/budget.js';
import type { HumanActionService } from './coordination.js';
import type { CostSchedulingService, CostDecision } from './cost-scheduling.js';

export interface RecoveryFacts { readonly attempts: number; readonly successes: number }
export interface DeliveryFacts { readonly integration: string; readonly formalStatus: string; readonly projectStatus: string; readonly trustScope?: string | null; readonly reviewerSources?: readonly string[]; readonly productionTrust?: string | null }
export interface CostReportInput {
  readonly projectId: string; readonly planId: string;
  readonly recovery?: RecoveryFacts; readonly delivery?: DeliveryFacts | null;
}
export interface CostReportJson {
  readonly projectId: string; readonly planVersionId: string | null; readonly generatedAt: string;
  readonly tasks: { readonly accepted: number; readonly submitted: number; readonly total: number; readonly acceptedKeys: readonly string[]; readonly delayedKeys: readonly string[]; readonly currentlyDelayedKeys: readonly string[] };
  readonly milestones: readonly { key: string; status: string }[];
  readonly acceptedOutcomes: readonly { taskKey: string; acceptanceId: string; commit: string | null; artifacts: readonly string[] }[];
  readonly cost: {
    readonly status: 'DEFINED' | 'PARTIAL' | 'UNDEFINED' | 'UNKNOWN';
    readonly currency: string; readonly actualUnits: number; readonly unknownUnits: number; readonly unsettledReservations: number;
    readonly simulated: true; readonly costPerAcceptedDeliverable: number | null; readonly reworkCostUnits: number;
    readonly reworkCostRatio: number | null; readonly roleActualUnits: Readonly<Record<string, number>>;
    readonly taskActualUnits: Readonly<Record<string, number>>; readonly attemptActualUnits: Readonly<Record<string, number>>;
    readonly models: readonly string[]; readonly pricingSources: readonly string[]; readonly usageSources: readonly string[];
    readonly billingReconciliation: 'NOT_A_PROVIDER_BILL' | 'PENDING' | 'RECONCILED';
  };
  readonly metrics: {
    readonly acceptedTaskRate: number | null; readonly humanInterventionRate: number | null; readonly recoverySuccessRate: number | null;
    readonly humanInterventions: number; readonly recovery: RecoveryFacts | null;
  };
  readonly windows: {
    readonly policyId: string | null; readonly policyHash: string | null; readonly currentTier: string | null;
    readonly starts: number; readonly discountStarts: number; readonly peakStarts: number; readonly urgentStarts: number;
    readonly deferred: number; readonly waiting: number; readonly blocked: number; readonly humanApprovals: number;
    readonly utilization: number | null; readonly nextOffPeakAt: string | null;
  };
  readonly repairs: { readonly rounds: number; readonly reworkOperations: number };
  readonly unknownOperationIds: readonly string[];
  readonly humanActions: readonly { requestId: string; status: string; taskId: string | null; requiredDecision: string; decision: string | null }[];
  readonly delivery: DeliveryFacts | null;
}
export interface CostReport { readonly json: CostReportJson; readonly markdown: string }
function ratio(numerator: number, denominator: number): number | null { return denominator > 0 ? numerator / denominator : null; }

/** Cost and delivery report over existing Ledger, Evidence, Human Action and
 * scheduling receipts. No second ledger and no invented cost. */
export class CostReportService {
  constructor(private readonly deps: { readonly core: CoreValue; readonly kernel: ExecutionKernel; readonly evidence: EvidenceService; readonly budget: BudgetService; readonly humanActions: HumanActionService; readonly cost?: CostSchedulingService | null }) { }
  report(input: CostReportInput): CostReport {
    const plan = this.deps.core.getPlan(Id.parse(input.planId));
    ensure(plan.projectId === Id.parse(input.projectId) && plan.activeVersionId, 'COST_REPORT_SCOPE', 'Active project plan required');
    const version = this.deps.core.getVersion(plan.activeVersionId);
    const tasks = this.deps.core.tasks(version.id), gates = this.deps.kernel.store.atomic(tx => tx.list('execution_gate_results'));
    const accepted = tasks.filter(task => task.status === 'COMPLETED' && task.acceptanceId);
    const submitted = tasks.filter(task => gates.some(gate => gate.taskId === task.id));
    const ledger = this.deps.budget.ledger(), reservations = this.deps.kernel.store.atomic(tx => tx.list('budget_reservations'));
    const repairs = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'AUTONOMY_REPAIR'));
    const repairInvocations = new Set<string>();
    for (const repair of repairs) { try { const content = this.deps.evidence.inspect(repair).content as { invocationIds?: string[] }; for (const id of content.invocationIds ?? []) repairInvocations.add(id); } catch { /* historical repair Evidence remains readable by id */ } }
    const operations = this.deps.kernel.store.atomic(tx => tx.list('external_operations'));
    const repairOperationIds = new Set(operations.filter(operation => operation.invocationId && repairInvocations.has(operation.invocationId)).map(operation => operation.id));
    const settlements = ledger.filter(entry => entry.kind === 'SETTLE'), actualUnits = settlements.reduce((sum, entry) => sum + (entry.actualCost ?? 0), 0);
    const reworkSettlements = settlements.filter(entry => repairOperationIds.has(entry.operationId));
    const reworkCostUnits = reworkSettlements.reduce((sum, entry) => sum + (entry.actualCost ?? 0), 0);
    const unknownUnits = reservations.filter(reservation => reservation.status === 'UNKNOWN').reduce((sum, reservation) => sum + reservation.amount, 0);
    const unsettledReservations = reservations.filter(reservation => reservation.status === 'HELD').length;
    const roleActualUnits: Record<string, number> = {}, taskActualUnits: Record<string, number> = {}, attemptActualUnits: Record<string, number> = {};
    const taskKeys = new Map(tasks.map(task => [task.id, task.spec.key]));
    const modelSet = new Set<string>();
    for (const entry of settlements) {
      const role = entry.roleId ?? 'UNATTRIBUTED', key = entry.taskId !== undefined ? taskKeys.get(entry.taskId) ?? entry.taskId : 'PLANNING';
      roleActualUnits[role] = (roleActualUnits[role] ?? 0) + (entry.actualCost ?? 0);
      taskActualUnits[key] = (taskActualUnits[key] ?? 0) + (entry.actualCost ?? 0);
      if (entry.attemptId !== undefined)
        attemptActualUnits[entry.attemptId] = (attemptActualUnits[entry.attemptId] ?? 0) + (entry.actualCost ?? 0);
      modelSet.add(`${entry.modelProvider}/${entry.modelId}`);
    }
    const pricingById = new Map(this.deps.kernel.store.atomic(tx => tx.list('pricing_snapshots')).map(price => [price.id, price.pricingSource ?? null] as const));
    const pricingSources = [...new Set(settlements.map(entry => pricingById.get(entry.pricingSnapshotId) ?? null).filter((value): value is string => value !== null))].sort();
    const usageSources = [...new Set(ledger.map(entry => entry.usageStatus))].sort();
    const billingReconciliation = pricingSources.length > 0 && pricingSources.every(source => ['FREE_TIER_NO_METERED_PRICE', 'LOCAL_DETERMINISTIC_FIXTURE', 'TEST_ONLY_FREE_TIER', 'VERIFIED_TEST_REFERENCE'].includes(source)) ? 'NOT_A_PROVIDER_BILL' as const : 'PENDING' as const;
    const decisions = this.deps.cost?.decisions(input.projectId) ?? [];
    const latest = new Map<string, CostDecision>();
    for (const decision of decisions) latest.set(decision.taskId, decision);
    const delayedKeys = [...new Set(decisions.filter(decision => decision.type !== 'START_NOW').map(decision => decision.taskKey))]
      , currentlyDelayedKeys = tasks.filter(task => { const decision = latest.get(task.id); return task.status === 'READY' && decision !== undefined && decision.type !== 'START_NOW'; }).map(task => task.spec.key);
    const starts = decisions.filter(decision => decision.type === 'START_NOW');
    const windowStatus = this.deps.cost?.status(Date.parse(this.deps.kernel.runtime.now())) ?? null;
    const humanViews = this.deps.humanActions.list(input.projectId), resolvedHuman = humanViews.filter(view => view.status === 'RESOLVED');
    const unknownOperations = this.deps.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => ['UNKNOWN', 'MANUAL_REVIEW', 'RECONCILING'].includes(operation.status)));
    // Delivery facts are derived from durable events/receipts, never from a caller
    // that can silently omit them (which produced a false UNKNOWN in Phase 4F).
    const integrationAccepted = this.deps.kernel.store.atomic(tx => tx.repositories.events.list().some(event => event.eventType === 'delivery.integration_accepted' && event.planVersionId === version.id));
    let formalProject: { planVersionId: string; status: string; trustScope?: string | undefined; reviewerSources?: string[] | undefined; productionTrust?: string | undefined } | null = null;
    try {
      const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
      if (db) {
        const rows = db.prepare("SELECT result FROM command_receipts WHERE key LIKE 'auto/formal/%/project' ORDER BY rowid DESC").all() as { result: string }[];
        for (const row of rows) {
          try {
            const parsed = z.object({ planVersionId: Text, status: Text, trustScope: Text.optional(), reviewerSources: z.array(Text).optional(), productionTrust: Text.optional() }).parse(JSON.parse(row.result) as unknown);
            if (parsed.planVersionId === version.id) { formalProject = parsed; break; }
          } catch { /* historical or unrelated receipt */ }
        }
      }
    } catch { formalProject = null; }
    const computedDelivery: DeliveryFacts = {
      integration: integrationAccepted ? 'ACCEPTED' : 'PENDING',
      formalStatus: formalProject?.status ?? 'PENDING',
      projectStatus: formalProject?.status ?? 'PENDING',
      ...(formalProject?.trustScope !== undefined ? { trustScope: formalProject.trustScope } : {}),
      ...(formalProject?.reviewerSources !== undefined ? { reviewerSources: formalProject.reviewerSources } : {}),
      ...(formalProject?.productionTrust !== undefined ? { productionTrust: formalProject.productionTrust } : {}),
    };
    const delivery = input.delivery ?? computedDelivery;
    const outcomes = accepted.map(task => {
      const acceptance = this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!));
      const result = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.taskId === task.id && record.evidenceType === 'WORKTREE_RESULT').at(-1));
      const artifacts = acceptance.artifactEvidenceIds.flatMap(id => {
        try { const content = this.deps.evidence.inspect(this.deps.kernel.store.atomic(tx => tx.get('evidence_records', id))); return [z.object({ runtimeSource: z.object({ name: Text }) }).parse(content.content).runtimeSource.name]; }
        catch { return []; }
      });
      const commit = result ? z.object({ commit: Text }).parse(this.deps.evidence.inspect(result).content).commit : null;
      return { taskKey: task.spec.key, acceptanceId: task.acceptanceId!, commit, artifacts };
    });
    const status: CostReportJson['cost']['status'] = unknownUnits > 0 || unsettledReservations > 0 ? (actualUnits > 0 || accepted.length > 0 ? 'PARTIAL' : 'UNKNOWN') : accepted.length > 0 ? 'DEFINED' : 'UNDEFINED';
    const json: CostReportJson = {
      projectId: input.projectId, planVersionId: version.id, generatedAt: this.deps.kernel.runtime.now(),
      tasks: { accepted: accepted.length, submitted: submitted.length, total: tasks.length, acceptedKeys: accepted.map(task => task.spec.key), delayedKeys, currentlyDelayedKeys },
      milestones: this.deps.core.milestones(version.id).map(milestone => ({ key: milestone.spec.key, status: milestone.status })), acceptedOutcomes: outcomes,
      cost: {
        status, currency: this.deps.kernel.store.atomic(tx => tx.list('budget_accounts').find(account => account.projectId === input.projectId)?.currency ?? 'USD'),
        actualUnits, unknownUnits, unsettledReservations, simulated: true,
        costPerAcceptedDeliverable: ratio(actualUnits, accepted.length), reworkCostUnits, reworkCostRatio: ratio(reworkCostUnits, actualUnits), roleActualUnits, taskActualUnits, attemptActualUnits,
        models: [...modelSet].sort(), pricingSources, usageSources, billingReconciliation,
      },
      metrics: {
        acceptedTaskRate: ratio(accepted.length, submitted.length), humanInterventionRate: ratio(resolvedHuman.length, accepted.length),
        recoverySuccessRate: input.recovery ? ratio(input.recovery.successes, input.recovery.attempts) : null,
        humanInterventions: resolvedHuman.length, recovery: input.recovery ?? null,
      },
      windows: {
        policyId: windowStatus?.policyId ?? null, policyHash: windowStatus?.policyHash ?? null, currentTier: windowStatus?.tier ?? null,
        starts: starts.length, discountStarts: starts.filter(decision => decision.tier === 'OFF_PEAK').length, peakStarts: starts.filter(decision => decision.tier === 'PEAK').length,
        urgentStarts: starts.filter(decision => decision.via === 'URGENT_AUTHORIZED').length, deferred: decisions.filter(decision => decision.type === 'DEFER_UNTIL').length,
        waiting: decisions.filter(decision => decision.type === 'WAIT_FOR_VERIFIED_PRICE').length, blocked: decisions.filter(decision => decision.type === 'BLOCKED_BY_BUDGET').length,
        humanApprovals: decisions.filter(decision => decision.type === 'HUMAN_APPROVAL_REQUIRED').length,
        utilization: ratio(starts.filter(decision => decision.tier === 'OFF_PEAK').length, starts.length), nextOffPeakAt: windowStatus?.nextOffPeakAt ?? null,
      },
      repairs: { rounds: repairs.length, reworkOperations: reworkSettlements.length },
      unknownOperationIds: unknownOperations.map(operation => operation.id),
      humanActions: humanViews.map(view => ({ requestId: view.request.requestId, status: view.status, taskId: view.request.taskId, requiredDecision: view.request.requiredDecision, decision: view.resolution?.decision ?? null })),
      delivery: delivery,
    };
    return { json, markdown: this.markdown(json) };
  }
  private markdown(report: CostReportJson): string {
    const lines: string[] = [
      `# Night Dev Report`, '', `Project: ${report.projectId}`, `PlanVersion: ${report.planVersionId ?? 'NONE'}`, `Generated: ${report.generatedAt}`, '',
      `## Delivery`, '', `Accepted: ${report.tasks.accepted}/${report.tasks.total} (submitted ${report.tasks.submitted})`, `Accepted Tasks: ${report.tasks.acceptedKeys.join(', ') || 'none'}`,
      `Milestones: ${report.milestones.map(milestone => `${milestone.key}=${milestone.status}`).join(', ') || 'none'}`, `Integration: ${report.delivery?.integration ?? 'UNKNOWN'}`, `Formal: ${report.delivery?.formalStatus ?? 'UNKNOWN'}`, `Project: ${report.delivery?.projectStatus ?? 'UNKNOWN'}`,
      `Formal trust scope: ${report.delivery?.trustScope ?? 'UNKNOWN'}`, `Reviewer sources: ${report.delivery?.reviewerSources?.join(', ') || 'UNKNOWN'}`, `Production trust: ${report.delivery?.productionTrust ?? 'UNKNOWN'}`, '',
      `## Cost (PERSISTED LEDGER)`, '', `Status: ${report.cost.status}`, `Actual attributed units: ${report.cost.actualUnits}`, `Unknown units: ${report.cost.unknownUnits}`, `Unsettled reservations: ${report.cost.unsettledReservations}`,
      `Cost per Accepted Deliverable: ${report.cost.costPerAcceptedDeliverable ?? 'UNDEFINED'}`, `Rework cost: ${report.cost.reworkCostUnits} (ratio ${report.cost.reworkCostRatio ?? 'UNDEFINED'})`,
      `Role actual units: ${Object.entries(report.cost.roleActualUnits).map(([role, units]) => `${role}=${units}`).join(', ') || 'none'}`,
      `Task actual units: ${Object.entries(report.cost.taskActualUnits).map(([task, units]) => `${task}=${units}`).join(', ') || 'none'}`,
      `Models: ${report.cost.models.join(', ') || 'none'}`, `Pricing sources: ${report.cost.pricingSources.join(', ') || 'none'}`, `Usage sources: ${report.cost.usageSources.join(', ') || 'none'}`, `Billing reconciliation: ${report.cost.billingReconciliation}`, '',
      `## Price windows`, '', `Policy: ${report.windows.policyId ?? 'none'}`, `Tier now: ${report.windows.currentTier ?? 'UNKNOWN'}`, `Starts: ${report.windows.starts} (discount ${report.windows.discountStarts}, peak ${report.windows.peakStarts}, urgent ${report.windows.urgentStarts})`,
      `Deferred: ${report.windows.deferred}; waiting for verified price: ${report.windows.waiting}; blocked by budget: ${report.windows.blocked}`,
      `Delayed Tasks: ${report.tasks.delayedKeys.join(', ') || 'none'}`, `Currently Waiting For The Next Window: ${report.tasks.currentlyDelayedKeys.join(', ') || 'none'}`, `Next discount window: ${report.windows.nextOffPeakAt ?? 'UNKNOWN'}`, '',
      `## Repairs and recovery`, '', `Repair rounds: ${report.repairs.rounds}; rework operations: ${report.repairs.reworkOperations}`, `Recovery success rate: ${report.metrics.recoverySuccessRate ?? 'UNKNOWN'}`,
      `Accepted Task rate: ${report.metrics.acceptedTaskRate ?? 'UNDEFINED'}`, `Human intervention rate: ${report.metrics.humanInterventionRate ?? 'UNDEFINED'}`, '',
      `## Unknown and human decisions`, '', `UNKNOWN Operations: ${report.unknownOperationIds.join(', ') || 'none'}`,
      `Human actions: ${report.humanActions.map(action => `${action.requiredDecision}:${action.status}`).join(', ') || 'none'}`, '',
      `## Boundary`, '', `All attributed costs come from the persisted Ledger. Free-tier and local fixture prices are not a provider invoice; provider reconciliation remains a separate explicit state.`, '',
    ];
    return lines.join('\n');
  }
}
