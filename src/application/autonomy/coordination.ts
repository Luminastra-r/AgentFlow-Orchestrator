import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { Id, Key, Text, Utc, type DomainEvent, type Task } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import { defaultRetry, type ConsumerResult, type ConsumerSpec } from '../../domain/event/engine.js';
import type { ConsumerContext } from '../events/consumer.js';
import type { Core as CoreValue } from '../core.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { AttemptService } from '../execution/attempts.js';
import type { ExecutionGate } from '../execution/gate.js';
import type { BudgetService } from '../execution/budget.js';

/** Bounded repair policy. Limits are configurable per project run; nothing here
 * raises a limit. A human authorization may add repairs through a durable,
 * auditable Human Action resolution. */
export const RepairPolicySchema = z.strictObject({
  maxRepairsPerTask: z.number().int().min(0).max(20).default(1),
  maxRepairsPerRun: z.number().int().min(0).max(100).default(20),
  maxAttemptsPerTask: z.number().int().min(1).max(20).default(3),
  /** Approved per-Task overrides. A Task absent from this map uses maxRepairsPerTask. */
  perTask: z.record(Key, z.number().int().min(0).max(20)).optional(),
});
export type RepairPolicy = z.infer<typeof RepairPolicySchema>;
export const DEFAULT_REPAIR_POLICY: RepairPolicy = RepairPolicySchema.parse({});

export const DecisionType = z.enum(['CONTINUE_INDEPENDENT_TASKS', 'REQUEST_BOUNDED_REPAIR', 'REQUEST_PLANNER_DIAGNOSIS', 'PROPOSE_REPLAN', 'WAIT_FOR_HUMAN', 'PAUSE_AFFECTED_SCOPE', 'RESUME_APPROVED_WORK', 'NO_ACTION']);
export type DecisionType = z.infer<typeof DecisionType>;

export const CoordinationDecisionSchema = z.strictObject({
  decisionId: Id, projectId: Id, planVersionId: Id, triggerEventId: Id, affectedTaskIds: z.array(Id),
  observedFacts: z.unknown(), decisionType: DecisionType, reason: Text, authorizationReference: Text,
  evidenceReferences: z.array(Id), proposedNextAction: Text, decisionIdempotencyKey: Text, recordedAt: Utc,
});
export type CoordinationDecision = z.infer<typeof CoordinationDecisionSchema>;

export const HumanActionRequestSchema = z.strictObject({
  requestId: Id, projectId: Id, planVersionId: Id, taskId: Id.nullable(), attemptId: Id.nullable(), triggerEventId: Id,
  problem: Text, facts: z.unknown(), attemptedActions: z.array(Text), blockedReason: Text, requiredDecision: Text,
  options: z.array(z.strictObject({ option: Key, description: Text })), budgetImpact: Text,
  evidenceReferences: z.array(Id), requestedAt: Utc, status: z.literal('OPEN'),
});
export type HumanActionRequest = z.infer<typeof HumanActionRequestSchema>;
export const HumanActionResolutionSchema = z.strictObject({
  requestId: Id, projectId: Id, taskId: Id.nullable(), decision: z.enum(['AUTHORIZE_REPAIR', 'REQUEST_REPLAN', 'REJECTED', 'ACKNOWLEDGED']),
  actor: Text, additionalRepairs: z.number().int().min(0).max(10), note: Text, resolvedAt: Utc,
});
export type HumanActionResolution = z.infer<typeof HumanActionResolutionSchema>;
export interface HumanActionView { readonly request: HumanActionRequest; readonly resolution: HumanActionResolution | null; readonly status: 'OPEN' | 'RESOLVED' }

function stableUuid(runtime: { hash(value: unknown): string }, label: string, ...parts: readonly string[]): string {
  const h = runtime.hash({ label, parts });
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function receipts(db: DatabaseSync | undefined, pattern: string): readonly { key: string; result: unknown }[] {
  if (!db) return [];
  return (db.prepare('SELECT key,result FROM command_receipts WHERE key LIKE ? ORDER BY rowid').all(pattern) as { key: string; result: string }[])
    .map(row => ({ key: row.key, result: JSON.parse(row.result) as unknown }));
}

/** Durable Human Action Requests. They reuse Command Receipts as the audit log;
 * they add no message bus, console or second approval system. */
export class HumanActionService {
  constructor(private readonly deps: { readonly kernel: ExecutionKernel; readonly evidence: EvidenceService }) { }
  private db(): DatabaseSync | undefined { return this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined; }
  requestId(projectId: string, taskId: string | null, triggerEventId: string, problemClass: string, attempt: number): string {
    return stableUuid(this.deps.kernel.runtime, 'human-action', projectId, taskId ?? 'project', triggerEventId, problemClass, String(attempt));
  }
  request(input: Omit<HumanActionRequest, 'requestId' | 'requestedAt' | 'status' | 'projectId'> & { projectId?: string; requestId?: string }, key: string): HumanActionRequest {
    const requestId = input.requestId ?? stableUuid(this.deps.kernel.runtime, 'human-action', input.triggerEventId, input.problem);
    const body = HumanActionRequestSchema.parse({ ...input, requestId, projectId: input.projectId ?? this.projectOf(input.planVersionId), requestedAt: this.deps.kernel.runtime.now(), status: 'OPEN' });
    return this.deps.kernel.command('human-action-request', key, { requestId }, HumanActionRequestSchema, () => body);
  }
  private projectOf(planVersionId: string): string {
    return this.deps.kernel.store.atomic(tx => tx.repositories.plans.get(tx.repositories.versions.get(planVersionId).planId).projectId);
  }
  get(requestId: string): HumanActionRequest | null {
    const row = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(`auto/human-action/${requestId}`));
    return row ? HumanActionRequestSchema.parse(row.result) : null;
  }
  resolutionOf(requestId: string): HumanActionResolution | null {
    const row = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(`auto/human-action/${requestId}/resolution`));
    return row ? HumanActionResolutionSchema.parse(row.result) : null;
  }
  list(projectId: string): readonly HumanActionView[] {
    return receipts(this.db(), 'auto/human-action/%').filter(row => !row.key.endsWith('/resolution'))
      .map(row => HumanActionRequestSchema.safeParse(row.result)).filter(parsed => parsed.success)
      .map(parsed => parsed.data).filter(request => request.projectId === projectId)
      .map(request => { const resolution = this.resolutionOf(request.requestId); return { request, resolution, status: resolution ? 'RESOLVED' as const : 'OPEN' as const }; });
  }
  /** Trusted reply interface. Identity authentication is not implemented in this
   * phase; the caller is the host/operator, never a model or role invocation. */
  resolve(requestId: string, input: { decision: HumanActionResolution['decision']; actor: string; additionalRepairs?: number; note: string }, _key: string): HumanActionResolution {
    const request = this.get(requestId); ensure(request, 'HUMAN_ACTION_NOT_FOUND', 'Human Action Request does not exist');
    ensure(!this.resolutionOf(requestId), 'HUMAN_ACTION_RESOLVED', 'Human Action Request is already resolved');
    const resolution = HumanActionResolutionSchema.parse({ requestId, projectId: request.projectId, taskId: request.taskId, decision: input.decision, actor: input.actor, additionalRepairs: input.decision === 'AUTHORIZE_REPAIR' ? (input.additionalRepairs ?? 1) : 0, note: input.note, resolvedAt: this.deps.kernel.runtime.now() });
    return this.deps.kernel.command('human-action-resolution', `auto/human-action/${requestId}/resolution`, { requestId, decision: resolution.decision }, HumanActionResolutionSchema, () => resolution);
  }
  /** Extra repairs a human explicitly authorized. PM decisions cannot add to this. */
  authorization(taskId: string, projectId: string): { task: number; run: number } {
    const rows = receipts(this.db(), 'auto/human-action/%/resolution').map(row => HumanActionResolutionSchema.safeParse(row.result)).filter(parsed => parsed.success)
      .map(parsed => parsed.data).filter(resolution => resolution.projectId === projectId && resolution.decision === 'AUTHORIZE_REPAIR');
    return { task: rows.filter(resolution => resolution.taskId === taskId).reduce((sum, resolution) => sum + resolution.additionalRepairs, 0), run: rows.reduce((sum, resolution) => sum + resolution.additionalRepairs, 0) };
  }
}

/** Durable accounting of bounded repairs. Each repair is one Evidence record, so
 * per-Task and per-Run usage survive a restart and cannot be double counted. */
export class RepairLedger {
  constructor(private readonly kernel: ExecutionKernel, private readonly evidence: EvidenceService | null, readonly policy: RepairPolicy, private readonly humanActions: HumanActionService) { }
  withKernel(kernel: ExecutionKernel): RepairLedger { return new RepairLedger(kernel, this.evidence, this.policy, this.humanActions); }
  usage(taskId: string, projectId: string): { task: number; run: number } {
    const records = this.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'AUTONOMY_REPAIR'));
    return { task: records.filter(record => record.taskId === taskId).length, run: records.filter(record => record.projectId === projectId).length };
  }
  limits(taskId: string, projectId: string, taskKey?: string): { task: number; run: number } {
    const extra = this.humanActions.authorization(taskId, projectId), base = taskKey && this.policy.perTask?.[taskKey] !== undefined ? this.policy.perTask[taskKey]! : this.policy.maxRepairsPerTask;
    return { task: base + extra.task, run: this.policy.maxRepairsPerRun + extra.run };
  }
  decision(task: Task): { allowed: boolean; reason: string; facts: Record<string, number> } {
    const usage = this.usage(task.id, task.projectId), limits = this.limits(task.id, task.projectId, task.spec.key);
    const facts = { repairsUsed: usage.task, repairsAllowed: limits.task, runRepairsUsed: usage.run, runRepairsAllowed: limits.run };
    if (usage.task >= limits.task) return { allowed: false, reason: 'TASK_REPAIR_LIMIT', facts };
    if (usage.run >= limits.run) return { allowed: false, reason: 'RUN_REPAIR_LIMIT', facts };
    return { allowed: true, reason: 'REPAIR_AVAILABLE', facts };
  }
  /** Records one bounded repair attempt before any repair Builder call is sent. */
  record(task: Task, attemptId: string, round: number, reason: string, evidenceIds: readonly string[], invocationIds: readonly string[] = []): string {
    ensure(this.evidence, 'REPAIR_EVIDENCE', 'Repair accounting requires the Evidence service');
    const record = this.evidence!.recorder('SYSTEM_VERIFICATION', 'autonomy-repair-ledger').record({
      attemptId, operationId: null, evidenceType: 'AUTONOMY_REPAIR',
      content: { taskId: task.id, taskKey: task.spec.key, attemptId, round, reason: reason.slice(0, 1000), approvedScope: [...task.spec.expectedOutputs], evidenceIds: [...evidenceIds], invocationIds: [...invocationIds] },
    }, `auto/repair/${attemptId}/${round}`);
    this.evidence!.verify(record.id);
    return record.id;
  }
}

export interface CoordinationConfig { readonly projectId: string; readonly planId: string; readonly repair: RepairPolicy }
export interface CoordinationDeps {
  readonly core: CoreValue; readonly kernel: ExecutionKernel; readonly evidence: EvidenceService; readonly attempts: AttemptService;
  readonly gate: ExecutionGate; readonly humanActions: HumanActionService; readonly repair: RepairLedger; readonly budget?: BudgetService;
  readonly config: CoordinationConfig;
}
interface TaskFacts {
  readonly taskId: string; readonly taskKey: string; readonly status: string; readonly acceptanceId: string | null;
  readonly attemptId: string | null; readonly attemptStatus: string | null; readonly attemptCount: number;
  readonly unknownOperationIds: readonly string[]; readonly liveOperationIds: readonly string[];
  readonly repairsUsed: number; readonly repairsAllowed: number; readonly runRepairsUsed: number; readonly runRepairsAllowed: number;
  readonly readyTaskKeys: readonly string[]; readonly blockedTaskKeys: readonly string[]; readonly completedTaskKeys: readonly string[];
  readonly planActive: boolean;
}

/** Event-triggered PM coordination. It is a durable EventEngine consumer, never a
 * periodic model supervisor. Every decision and escalation is derived from
 * persisted facts and recorded with a deterministic idempotency key. */
export class ProjectCoordinator {
  constructor(private readonly deps: CoordinationDeps) { }
  get humanActions(): HumanActionService { return this.deps.humanActions; }
  get repair(): RepairLedger { return this.deps.repair; }
  consumer(): { spec: ConsumerSpec; handle(event: DomainEvent, context: ConsumerContext): ConsumerResult } {
    return {
      spec: { name: 'pm-coordination', version: '1', eventTypes: ['task.blocked', 'task.failed', 'operation.unknown', 'operation.manual_review'], ordered: true, retry: defaultRetry },
      handle: (event, context) => this.handle(event, context),
    };
  }
  /** The consumer only observes durable facts and records its decision in the
   * EventEngine Inbox, inside the delivery transaction. It performs no external
   * action. `materialize` turns those exactly-once decisions into queryable
   * receipts and Human Action Requests on the next driver pass. */
  private handle(event: DomainEvent, context: ConsumerContext): ConsumerResult {
    if (!event.planVersionId) return { outcome: 'NOOP' as const, detail: 'Event has no plan version' };
    const task = context.core.getTask(event.aggregateId);
    if (task.planVersionId !== event.planVersionId) return { outcome: 'NOOP' as const, detail: 'Task no longer belongs to the event plan' };
    const facts = this.facts(context.core, task, event.planVersionId);
    const decision = this.decide(task, facts);
    const detail = JSON.stringify({
      decisionType: decision.type, problemClass: decision.problemClass, problem: decision.problem, reason: decision.reason,
      requiredDecision: decision.requiredDecision, next: decision.next, options: decision.options,
      taskId: task.id, planVersionId: event.planVersionId, attemptId: facts.attemptId,
      repairsUsed: facts.repairsUsed, repairsAllowed: facts.repairsAllowed, runRepairsUsed: facts.runRepairsUsed, runRepairsAllowed: facts.runRepairsAllowed,
      unknownOperationIds: facts.unknownOperationIds.slice(0, 4), readyTaskKeys: facts.readyTaskKeys.slice(0, 12),
    });
    return { outcome: 'APPLIED' as const, detail: detail.slice(0, 3900) };
  }
  /** Materializes pending Inbox decisions into durable receipts and escalation
   * requests. Idempotent by the triggering event identity. */
  materialize(): number {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    if (!db) return 0;
    const rows = db.prepare("SELECT i.data AS inbox, e.data AS event FROM consumer_inbox i JOIN events e ON e.id=i.event_id WHERE json_extract(i.data,'$.consumerId')=? ORDER BY i.rowid").all('pm-coordination:1') as { inbox: string; event: string }[];
    let count = 0;
    for (const row of rows) {
      const inbox = JSON.parse(row.inbox) as { eventId: string; result: { detail: string } }, event = JSON.parse(row.event) as DomainEvent;
      if (event.projectId !== this.deps.config.projectId) continue;
      const detail = z.strictObject({
        decisionType: DecisionType, problemClass: Text, problem: Text, reason: Text, requiredDecision: Text, next: Text,
        options: z.array(z.strictObject({ option: Key, description: Text })), taskId: Id, planVersionId: Id, attemptId: Id.nullable(),
        repairsUsed: z.number(), repairsAllowed: z.number(), runRepairsUsed: z.number(), runRepairsAllowed: z.number(),
        unknownOperationIds: z.array(Id), readyTaskKeys: z.array(Key),
      }).safeParse(JSON.parse(inbox.result.detail));
      if (!detail.success) continue;
      const data = detail.data, task = this.deps.core.getTask(data.taskId), gateEvidence = this.gateEvidence(task);
      const decisionKey = `auto/pm-decision/${event.id}/${this.deps.config.projectId}`;
      const existing = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(decisionKey));
      if (!existing) {
        const decisionId = stableUuid(this.deps.kernel.runtime, 'pm-decision', event.id, data.decisionType, data.taskId);
        this.deps.kernel.command('pm-decision', decisionKey, { eventId: event.id, taskId: data.taskId }, CoordinationDecisionSchema, () => CoordinationDecisionSchema.parse({
          decisionId, projectId: event.projectId, planVersionId: data.planVersionId, triggerEventId: event.id, affectedTaskIds: [data.taskId],
          observedFacts: { repairsUsed: data.repairsUsed, repairsAllowed: data.repairsAllowed, runRepairsUsed: data.runRepairsUsed, runRepairsAllowed: data.runRepairsAllowed, unknownOperationIds: data.unknownOperationIds, readyTaskKeys: data.readyTaskKeys },
          decisionType: data.decisionType, reason: data.reason, authorizationReference: data.decisionType === 'WAIT_FOR_HUMAN' ? 'HUMAN_ACTION_REQUEST' : 'APPROVED_PLAN_AND_POLICY',
          evidenceReferences: [...data.unknownOperationIds, ...gateEvidence], proposedNextAction: data.next, decisionIdempotencyKey: decisionKey, recordedAt: this.deps.kernel.runtime.now(),
        }));
        count++;
      }
      if (data.decisionType !== 'WAIT_FOR_HUMAN') continue;
      const independent = data.readyTaskKeys.filter(key => key !== task.spec.key);
      const followKey = independent.length ? 'CONTINUE_INDEPENDENT_TASKS' as const : 'REQUEST_PLANNER_DIAGNOSIS' as const;
      const followUp = `auto/pm-decision/${event.id}/${followKey === 'CONTINUE_INDEPENDENT_TASKS' ? 'continue' : 'diagnosis'}/${event.projectId}`;
      if (!this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(followUp))) {
        this.recordDecision({
          projectId: event.projectId, planVersionId: data.planVersionId, triggerEventId: event.id, taskId: data.taskId, decisionType: followKey,
          reason: followKey === 'CONTINUE_INDEPENDENT_TASKS' ? 'Independent authorized Ready Tasks remain executable' : 'No independent Ready Task remains; a bounded Planner diagnosis is the next legal step',
          authorizationReference: 'APPROVED_PLAN_AND_POLICY', evidenceReferences: [], proposedNextAction: followKey === 'CONTINUE_INDEPENDENT_TASKS' ? `Continue ${independent.join(', ')}` : 'Request a bounded Planner replan proposal that still requires trusted approval',
        }, followUp);
        count++;
      }
      const requestId = this.deps.humanActions.requestId(event.projectId, data.taskId, event.id, data.problemClass, data.repairsUsed);
      if (this.deps.humanActions.get(requestId)) continue;
      this.deps.humanActions.request({
        requestId, projectId: event.projectId, planVersionId: data.planVersionId, taskId: data.taskId, attemptId: data.attemptId, triggerEventId: event.id,
        problem: data.problem, facts: { repairsUsed: data.repairsUsed, repairsAllowed: data.repairsAllowed, unknownOperationIds: data.unknownOperationIds, readyTaskKeys: data.readyTaskKeys },
        attemptedActions: [...(data.repairsUsed ? [`Bounded repair rounds executed: ${data.repairsUsed}/${data.repairsAllowed}`] : []), 'Automatic continuation stopped; no budget or scope was changed'],
        blockedReason: task.reason ?? 'Automatic continuation cannot proceed safely', requiredDecision: data.requiredDecision, options: data.options,
        budgetImpact: 'Additional work requires Builder/Reviewer/PM invocations charged to the existing role budget accounts; PM cannot raise a limit',
        evidenceReferences: gateEvidence,
      }, `auto/human-action/${requestId}`);
      count++;
    }
    return count;
  }
  private gateEvidence(task: Task): string[] {
    return this.deps.kernel.store.atomic(tx => tx.list('execution_gate_results').filter(result => result.taskId === task.id).map(result => result.id).slice(-4));
  }
  private rows<T>(table: string): readonly T[] {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    return db ? (db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all() as { data: string }[]).map(row => JSON.parse(row.data) as T) : [];
  }
  private facts(core: CoreValue, task: Task, planVersionId: string): TaskFacts {
    const tasks = core.tasks(planVersionId);
    const heads = this.rows<{ taskId: string; attemptId: string }>('execution_heads'), head = heads.find(row => row.taskId === task.id);
    const attempts = this.rows<{ taskId: string; id: string; status: string }>('task_attempts');
    const attempt = head ? attempts.find(row => row.id === head.attemptId) ?? null : null;
    const operations = head ? this.rows<{ attemptId: string; id: string; status: string }>('external_operations').filter(operation => operation.attemptId === head.attemptId) : [];
    const repairs = this.rows<{ taskId: string; projectId: string; evidenceType: string }>('evidence_records').filter(record => record.evidenceType === 'AUTONOMY_REPAIR');
    const limits = this.deps.repair.limits(task.id, task.projectId, task.spec.key);
    const versions = core.getVersion(planVersionId), plan = core.getPlan(versions.planId), run = core.getRun(plan.runId);
    return {
      taskId: task.id, taskKey: task.spec.key, status: task.status, acceptanceId: task.acceptanceId,
      attemptId: attempt?.id ?? null, attemptStatus: attempt?.status ?? null, attemptCount: attempts.filter(row => row.taskId === task.id).length,
      unknownOperationIds: operations.filter(operation => ['PREPARED', 'UNKNOWN', 'RECONCILING', 'MANUAL_REVIEW'].includes(operation.status)).map(operation => operation.id),
      liveOperationIds: operations.filter(operation => ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'RECONCILING'].includes(operation.status)).map(operation => operation.id),
      repairsUsed: repairs.filter(record => record.taskId === task.id).length, repairsAllowed: limits.task,
      runRepairsUsed: repairs.filter(record => record.projectId === task.projectId).length, runRepairsAllowed: limits.run,
      readyTaskKeys: tasks.filter(row => row.status === 'READY').map(row => row.spec.key), blockedTaskKeys: tasks.filter(row => ['BLOCKED', 'FAILED'].includes(row.status)).map(row => row.spec.key),
      completedTaskKeys: tasks.filter(row => row.status === 'COMPLETED').map(row => row.spec.key),
      planActive: plan.activeVersionId === planVersionId && versions.status === 'APPROVED' && run.state === 'ACTIVE',
    };
  }
  private decide(task: Task, facts: TaskFacts): { type: DecisionType; reason: string; next: string; problemClass: string; problem: string; requiredDecision: string; options: ({ option: string; description: string })[] } {
    const independent = facts.readyTaskKeys.filter(key => key !== facts.taskKey);
    if (task.status === 'COMPLETED') return { type: 'NO_ACTION', reason: 'Task already accepted', next: 'Continue with the next approved Task', problemClass: 'NONE', problem: 'None', requiredDecision: 'NONE', options: [] };
    if (facts.unknownOperationIds.length)
      return { type: 'WAIT_FOR_HUMAN', reason: 'An external operation outcome is unknown; a blind retry would duplicate a paid or non-idempotent request', next: 'Reconcile the unknown Operation using its persisted identity', problemClass: 'UNKNOWN_OPERATION', problem: `Unknown external operation for ${task.spec.key}`, requiredDecision: 'RECONCILE_UNKNOWN_OPERATION', options: [{ option: 'ACKNOWLEDGED', description: 'Record that the unknown operation remains under manual reconciliation' }, { option: 'REJECTED', description: 'Stop this Task until the provider can be queried' }] };
    if (facts.attemptCount >= this.deps.repair.policy.maxAttemptsPerTask)
      return { type: 'WAIT_FOR_HUMAN', reason: 'The per-Task execution Attempt limit is exhausted', next: 'Decide whether to authorize another Attempt or change the plan', problemClass: 'ATTEMPT_LIMIT', problem: `Attempt limit reached for ${task.spec.key}`, requiredDecision: 'AUTHORIZE_ATTEMPT_OR_REPLAN', options: [{ option: 'AUTHORIZE_REPAIR', description: 'Authorize one more bounded repair Attempt' }, { option: 'REQUEST_REPLAN', description: 'Ask the Planner for a bounded replan proposal' }] };
    if (facts.repairsUsed >= facts.repairsAllowed)
      return { type: 'WAIT_FOR_HUMAN', reason: `Bounded repair budget exhausted (${facts.repairsUsed}/${facts.repairsAllowed})`, next: 'Decide whether to authorize another bounded repair or request a plan change', problemClass: 'REPAIR_EXHAUSTED', problem: `Repair budget exhausted for ${task.spec.key}`, requiredDecision: 'AUTHORIZE_REPAIR_OR_REPLAN', options: [{ option: 'AUTHORIZE_REPAIR', description: 'Grant one additional bounded repair inside the Task Worktree' }, { option: 'REQUEST_REPLAN', description: 'Request a bounded Planner replan proposal' }, { option: 'REJECTED', description: 'Keep the Task blocked' }] };
    if (facts.runRepairsUsed >= facts.runRepairsAllowed)
      return { type: 'WAIT_FOR_HUMAN', reason: `Run-level repair budget exhausted (${facts.runRepairsUsed}/${facts.runRepairsAllowed})`, next: 'Decide whether the run may spend more repair effort', problemClass: 'RUN_REPAIR_EXHAUSTED', problem: `Run repair budget exhausted while handling ${task.spec.key}`, requiredDecision: 'AUTHORIZE_RUN_REPAIR_OR_REPLAN', options: [{ option: 'AUTHORIZE_REPAIR', description: 'Authorize additional repair effort in this run' }, { option: 'REJECTED', description: 'Keep the Task blocked' }] };
    if (independent.length)
      return { type: 'CONTINUE_INDEPENDENT_TASKS', reason: 'Independent authorized Tasks can still progress', next: `Continue ${independent.join(', ')} while this Task waits for a decision`, problemClass: 'INDEPENDENT_WORK', problem: `Blocked ${task.spec.key} does not stop independent work`, requiredDecision: 'NONE', options: [] };
    return { type: 'REQUEST_PLANNER_DIAGNOSIS', reason: 'No independent Ready Task remains and automatic repair is not applicable', next: 'Ask the Planner for a bounded diagnosis or replan proposal', problemClass: 'PLANNER_DIAGNOSIS', problem: `No automatic continuation remains for ${task.spec.key}`, requiredDecision: 'REQUEST_REPLAN', options: [{ option: 'REQUEST_REPLAN', description: 'Request a bounded Planner replan proposal' }] };
  }
  /** Trusted operator reply. It records the resolution, then (only for an
   * explicitly authorized repair) makes the Task legal to execute again. It does
   * not alter any budget account or acceptance record. */
  resolveHumanAction(requestId: string, input: { decision: HumanActionResolution['decision']; actor: string; additionalRepairs?: number; note: string }, key: string): { resolution: HumanActionResolution; resumedTaskId: string | null } {
    const request = this.deps.humanActions.get(requestId); ensure(request, 'HUMAN_ACTION_NOT_FOUND', 'Human Action Request does not exist');
    const resolution = this.deps.humanActions.resolve(requestId, input, key);
    let resumedTaskId: string | null = null;
    if (resolution.decision === 'AUTHORIZE_REPAIR' && request.taskId) {
      const task = this.deps.core.getTask(request.taskId);
      const version = this.deps.core.getVersion(task.planVersionId), plan = this.deps.core.getPlan(task.planId), run = this.deps.core.getRun(plan.runId);
      if (plan.activeVersionId === version.id && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && run.state === 'ACTIVE' && ['BLOCKED', 'FAILED'].includes(task.status)) {
        this.deps.core.transition(task.id, task.rowVersion, 'READY', 'Human authorized one bounded repair', { quiescent: true, blockResolved: true, retryAuthorized: true }, `${key}/resume`);
        resumedTaskId = task.id;
      }
      this.recordDecision({ projectId: request.projectId, planVersionId: request.planVersionId, triggerEventId: request.triggerEventId, taskId: task.id, decisionType: 'RESUME_APPROVED_WORK', reason: `Human resolution ${requestId}: ${resolution.decision}`, authorizationReference: `human-action/${requestId}`, evidenceReferences: [], proposedNextAction: resumedTaskId ? 'Resume the authorized Task' : 'No active plan Task could be resumed' }, `auto/pm-decision/human/${requestId}`);
    }
    return { resolution, resumedTaskId };
  }
  private recordDecision(input: { projectId: string; planVersionId: string; triggerEventId: string; taskId: string; decisionType: DecisionType; reason: string; authorizationReference: string; evidenceReferences: readonly string[]; proposedNextAction: string }, key: string): CoordinationDecision {
    const decisionId = stableUuid(this.deps.kernel.runtime, 'pm-decision', key);
    return this.deps.kernel.command('pm-decision', key, { decisionType: input.decisionType, taskId: input.taskId }, CoordinationDecisionSchema, () => CoordinationDecisionSchema.parse({
      decisionId, projectId: input.projectId, planVersionId: input.planVersionId, triggerEventId: input.triggerEventId, affectedTaskIds: [input.taskId],
      observedFacts: { reason: input.reason }, decisionType: input.decisionType, reason: input.reason, authorizationReference: input.authorizationReference,
      evidenceReferences: [...input.evidenceReferences], proposedNextAction: input.proposedNextAction, decisionIdempotencyKey: key, recordedAt: this.deps.kernel.runtime.now(),
    }));
  }
  /** Audits a bounded repair the driver is about to perform. The driver still
   * checks the durable budget first; this record cannot raise it. */
  recordRepair(task: Task, attemptId: string, round: number, facts: { repairsUsed: number; repairsAllowed: number; reason: string }): CoordinationDecision | null {
    const events = this.deps.core.events(task.id), trigger = events.filter(event => event.eventType === 'execution.rejected').at(-1) ?? events.at(-1);
    if (!trigger) return null;
    const key = `auto/pm-decision/repair/${attemptId}/${round}/${this.deps.config.projectId}`;
    if (this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(key))) return null;
    return this.recordDecision({
      projectId: task.projectId, planVersionId: task.planVersionId, triggerEventId: trigger.id, taskId: task.id, decisionType: 'REQUEST_BOUNDED_REPAIR',
      reason: `Bounded repair ${round} approved (${facts.repairsUsed}/${facts.repairsAllowed}): ${facts.reason}`.slice(0, 3900), authorizationReference: 'APPROVED_REPAIR_POLICY',
      evidenceReferences: [trigger.id], proposedNextAction: 'Repair inside the current Task Worktree and re-run the original Task Gate',
    }, key);
  }
  decisions(projectId: string): readonly CoordinationDecision[] {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    return receipts(db, 'auto/pm-decision/%').map(row => CoordinationDecisionSchema.safeParse(row.result)).filter(parsed => parsed.success).map(parsed => parsed.data).filter(decision => decision.projectId === projectId);
  }
  humanActionViews(): readonly HumanActionView[] { return this.deps.humanActions.list(this.deps.config.projectId); }
  /** Re-derivable, read-only coordination view. It projects existing SQLite facts;
   * it is not a second project memory. */
  view(): ProjectCoordinationView {
    const kernel = this.deps.kernel;
    const snapshot = kernel.store.atomic(tx => {
      const plan = tx.repositories.plans.get(this.deps.config.planId), run = tx.repositories.runs.get(plan.runId);
      const version = plan.activeVersionId ? tx.repositories.versions.get(plan.activeVersionId) : null;
      const tasks = version ? tx.repositories.tasks.list().filter(task => task.planVersionId === version.id) : [];
      const milestones = version ? tx.repositories.milestones.list().filter(milestone => milestone.planVersionId === version.id) : [];
      const heads = tx.list('execution_heads'), operations = tx.list('external_operations');
      const handoffs = tx.list('handoff_contracts').filter(handoff => handoff.project_id === this.deps.config.projectId);
      const incidents = tx.list('incident_contexts').filter(incident => incident.projectId === this.deps.config.projectId);
      const bindings = tx.list('evidence_records').filter(record => record.evidenceType === 'WORKTREE_BINDING' && (!version || record.planVersionId === version.id));
      const worktrees = bindings.map(record => this.deps.evidence.inspect(record)).filter(inspected => inspected.valid)
        .map(inspected => inspected.content as { taskKey?: string; alias?: string; worktreePath?: string; branch?: string; attemptId?: string }).filter(item => !!item.worktreePath && !!item.alias);
      return { plan, run, version, tasks, milestones, heads, operations, handoffs, incidents, worktrees };
    });
    const headFor = (taskId: string) => snapshot.heads.find(head => head.taskId === taskId) ?? null;
    const fences = this.fenceRows();
    const sessions = this.sessionRows();
    const accepted = snapshot.tasks.filter(task => task.status === 'COMPLETED' && task.acceptanceId).map(task => {
      const head = headFor(task.id), acceptance = task.acceptanceId ? this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!)) : null;
      return { taskKey: task.spec.key, taskId: task.id, acceptanceId: task.acceptanceId!, snapshotDigest: acceptance?.snapshotDigest ?? null, attemptId: head?.attemptId ?? null };
    });
    const open = this.humanActionViews().filter(view => view.status === 'OPEN');
    const unknown = snapshot.operations.filter(operation => ['UNKNOWN', 'MANUAL_REVIEW', 'RECONCILING'].includes(operation.status));
    const pendingHandoffs = snapshot.handoffs.filter(handoff => !this.handoffDispatched(handoff.id)).map(handoff => ({ handoffId: handoff.id, taskId: handoff.task_id, status: handoff.handoff_status, deadline: handoff.deadline }));
    const worktrees = snapshot.worktrees.map(tree => {
      const fence = fences.find(row => row.identity === String(tree.worktreePath).toLowerCase() || row.identity === String(tree.worktreePath));
      const related = sessions.filter(session => session.alias === tree.alias);
      return { taskKey: String(tree.taskKey), attemptId: String(tree.attemptId), path: String(tree.worktreePath), branch: String(tree.branch), fence: fence?.state ?? 'NONE', writerClosed: related.length > 0 && related.every(session => session.status === 'CLOSED') };
    });
    const nextLegalAction = open.length ? 'Await the recorded Human Action resolution; independent Ready Tasks may continue'
      : snapshot.tasks.some(task => task.status === 'READY') ? 'Execute the Ready Tasks through the existing continuation driver'
        : unknown.length ? 'Reconcile the unknown external operation before any retry'
          : snapshot.tasks.every(task => task.status === 'COMPLETED') ? 'Request integration/milestone/project acceptance' : 'No legal automatic action; a plan or human decision is required';
    return {
      projectId: this.deps.config.projectId, planId: this.deps.config.planId, planVersionId: snapshot.version?.id ?? null, planVersion: snapshot.version?.version ?? null,
      planStatus: snapshot.version?.status ?? 'NONE', runState: snapshot.run.state, milestones: snapshot.milestones.map(milestone => ({ key: milestone.spec.key, status: milestone.status })),
      readyTaskKeys: snapshot.tasks.filter(task => task.status === 'READY').map(task => task.spec.key),
      runningTaskKeys: snapshot.tasks.filter(task => ['DISPATCHING', 'RUNNING', 'REVIEW'].includes(task.status)).map(task => task.spec.key),
      blockedTaskKeys: snapshot.tasks.filter(task => ['BLOCKED', 'FAILED', 'PAUSED'].includes(task.status)).map(task => task.spec.key),
      completedTaskKeys: snapshot.tasks.filter(task => task.status === 'COMPLETED').map(task => task.spec.key),
      waitingForHuman: open.map(view => ({ requestId: view.request.requestId, taskId: view.request.taskId, problem: view.request.problem, requiredDecision: view.request.requiredDecision })),
      pendingHandoffs, unknownOperationIds: unknown.map(operation => operation.id), worktrees, accepted,
      pendingIntegration: snapshot.tasks.filter(task => task.spec.integrationGate).map(task => ({ taskKey: task.spec.key, gate: task.spec.integrationGate!, status: task.status })),
      budget: this.budgetStatus(), recentIncidents: snapshot.incidents.slice(-5).map(incident => ({ id: incident.id, taskId: incident.taskId, reasons: incident.relevantErrorRecords.slice(0, 3) })),
      nextLegalAction,
    };
  }
  private fenceRows(): readonly { identity: string; state: string }[] {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    return db ? (db.prepare('SELECT identity,state FROM workspace_fences').all() as { identity: string; state: string }[]).map(row => ({ identity: row.identity, state: row.state })) : [];
  }
  private sessionRows(): readonly { alias: string; status: string }[] {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    if (!db) return [];
    return (db.prepare('SELECT data FROM agent_sessions').all() as { data: string }[]).map(row => JSON.parse(row.data) as { workspaceAlias?: string; status?: string })
      .filter(session => !!session.workspaceAlias).map(session => ({ alias: session.workspaceAlias!, status: session.status ?? 'UNKNOWN' }));
  }
  private handoffDispatched(handoffId: string): boolean {
    return this.deps.kernel.store.atomic(tx => !!tx.repositories.receipts.get(`role-handoff-binding/${handoffId}`));
  }
  private budgetStatus() {
    if (!this.deps.budget) return [];
    return this.deps.kernel.store.atomic(tx => tx.list('budget_accounts').filter(account => account.projectId === this.deps.config.projectId)).map(account => {
      try { const balance = this.deps.budget!.balance(account.id); return { accountId: account.id, scope: account.scope, scopeId: account.scopeId, blocked: balance.blocked, available: balance.available }; }
      catch { return { accountId: account.id, scope: account.scope, scopeId: account.scopeId, blocked: true, available: 0 }; }
    });
  }
}
export interface ProjectCoordinationView {
  readonly projectId: string; readonly planId: string; readonly planVersionId: string | null; readonly planVersion: number | null;
  readonly planStatus: string; readonly runState: string; readonly milestones: readonly { key: string; status: string }[];
  readonly readyTaskKeys: readonly string[]; readonly runningTaskKeys: readonly string[]; readonly blockedTaskKeys: readonly string[];
  readonly completedTaskKeys: readonly string[];
  readonly waitingForHuman: readonly { requestId: string; taskId: string | null; problem: string; requiredDecision: string }[];
  readonly pendingHandoffs: readonly { handoffId: string; taskId: string; status: string; deadline: string }[];
  readonly unknownOperationIds: readonly string[];
  readonly worktrees: readonly { taskKey: string; attemptId: string; path: string; branch: string; fence: string; writerClosed: boolean }[];
  readonly accepted: readonly { taskKey: string; taskId: string; acceptanceId: string; snapshotDigest: string | null; attemptId: string | null }[];
  readonly pendingIntegration: readonly { taskKey: string; gate: string; status: string }[];
  readonly budget: readonly { accountId: string; scope: string; scopeId: string; blocked: boolean; available: number }[];
  readonly recentIncidents: readonly { id: string; taskId: string; reasons: readonly string[] }[];
  readonly nextLegalAction: string;
}
