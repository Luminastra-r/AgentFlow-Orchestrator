import { z } from 'zod';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Id, Key, type Task } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import { dependenciesSatisfied } from '../../domain/task/dag.js';
import type { RoleScope, AgentHandoffContract } from '../../domain/role-context.js';
import type { TaskAttempt } from '../../domain/execution/models.js';
import type { HandoffDeliveryOptions } from '../context/delivery.js';
import type { WakeSignal } from '../../ports/event-store.js';
import { Core, type Core as CoreValue } from '../core.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { AttemptService } from '../execution/attempts.js';
import type { BudgetService } from '../execution/budget.js';
import type { ExecutionGate } from '../execution/gate.js';
import type { AgentOrchestrator } from '../agents/orchestrator.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { RolePermissionService } from '../roles/role-service.js';
import type { ContextSourceService } from '../context/sources.js';
import type { ContextAssembler } from '../context/assembler.js';
import type { HandoffService } from '../context/handoff.js';
import type { RoleInvocationService } from '../roles/invocation.js';
import type { CrossRoleResultSets } from '../roles/result-sets.js';
import { ResultSetSchema } from '../roles/result-sets.js';
import type { HandoffDeliveryService } from '../context/delivery.js';
import type { EventEngine } from '../events/engine.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import { executeFixedCheck, isSupportedCheck, type FixedCheckFile } from './checks.js';
import { GitWorktreeService, WorktreeConfigSchema, type WorktreeBinding } from '../workspace/worktrees.js';
import { GitIntegrationCoordinator, IntegrationConfigSchema, type FormalAcceptancePort, type IntegrationStatus } from '../delivery/git-integration.js';
import { DEFAULT_REPAIR_POLICY, HumanActionService, ProjectCoordinator, RepairLedger, RepairPolicySchema } from './coordination.js';
import { planDrainRequested } from './replanning.js';
import { CostSchedulingConfigSchema, CostSchedulingService, type CostSchedulingStatus } from './cost-scheduling.js';
import { DEFAULT_PROGRESS_POLICY, ProgressPolicySchema, evaluateProgress, loadProgressHistory, recordProgress, type ProgressObservation } from './progress.js';
import { EvidenceBasedRecoveryService, LocalPatchRecoveryPolicySchema } from '../agents/recovery.js';

const RoleBudget = z.strictObject({ contractId: Id, budgetAccountId: Id });
/** Task granularity / re-planning policy. The approved Plan remains the single
 * source of task scope; this only decides when PM and Planner are consulted.
 * PER_TASK preserves the historical behaviour for every existing host; a Host
 * that wants the quality-first path opts in explicitly. */
export const PlanningPolicySchema = z.strictObject({
  /** APPROVED_PLAN_REUSE hands the approved Plan and its Task straight to the
   * Builder. PER_TASK keeps the earlier PM+Planner-per-Task behaviour. */
  mode: z.enum(['APPROVED_PLAN_REUSE', 'PER_TASK']).default('PER_TASK'),
  /** From this Attempt generation on, planning is consulted again so repeated
   * failures can be diagnosed instead of silently re-running the same prompt. */
  replanFromGeneration: z.number().int().min(1).max(10).default(2),
});
export type PlanningPolicy = z.infer<typeof PlanningPolicySchema>;
export const TaskContinuationPolicySchema = z.strictObject({
  /** A model turn that ends at max_tokens is continued in the same Session. */
  enabled: z.boolean().default(true),
  /** Diagnosis trigger for repeated identical stalls, never a global Turn cap. */
  maxStalledContinuations: z.number().int().min(1).max(10).default(2),
});
export type TaskContinuationPolicy = z.infer<typeof TaskContinuationPolicySchema>;
/** ACP stop reasons that mean "the turn was truncated by a model limit" rather
 * than "the role has finished speaking". Only these start a Continuation. */
const LIMIT_STOP_REASONS = new Set(['max_tokens', 'max_turn_requests']);
export const ContinuationConfigSchema = z.strictObject({
  projectId: Id, planId: Id, workspaceAlias: Key,
  roles: z.strictObject({ pm: RoleBudget, planner: RoleBudget, builder: RoleBudget, reviewer: RoleBudget }),
  tokenBudget: z.number().int().positive().max(1000000).default(200000),
  modelEstimatedCost: z.number().int().nonnegative().safe().default(500000),
  maxOutputTokens: z.number().int().positive().max(1000000).default(100),
  timeoutMs: z.number().int().positive().max(3500000).default(2000),
  handoffTtlMs: z.number().int().positive().max(3600000).default(120000),
  scanMs: z.number().int().min(10).max(60000).default(250),
  maxConcurrentTasks: z.number().int().min(1).max(4).default(1),
  planning: PlanningPolicySchema.default({ mode: 'PER_TASK', replanFromGeneration: 2 }),
  continuation: TaskContinuationPolicySchema.default({ enabled: true, maxStalledContinuations: 2 }),
  progress: ProgressPolicySchema.default({ maxRepeatedFailureSignatures: 2, maxRepeatedToolFailures: 3 }),
  repair: RepairPolicySchema.optional(),
  costScheduling: CostSchedulingConfigSchema.optional(),
  worktrees: WorktreeConfigSchema.optional(),
  integration: IntegrationConfigSchema.optional(),
  /** Operator-approved automatic convergence of provable local patch recovery.
   * Omitting it keeps every UNKNOWN decision manual. */
  recovery: LocalPatchRecoveryPolicySchema.optional(),
  /** TEST_ONLY keeps the deterministic fixture Reviewer usable for controlled
   * tests; PRODUCTION rejects any Reviewer that is not independently sourced. */
  reviewTrustMode: z.enum(['TEST_ONLY', 'PRODUCTION']).default('TEST_ONLY'),
});
export type ContinuationConfig = z.infer<typeof ContinuationConfigSchema>;
/** A role invocation may never outlive the context package it was assembled
 * against. Replanning derives a fresh bound from the current package instead of
 * reusing an earlier generation's Invocation deadline. */
export function clampInvocationDeadline(nowIso: string, ttlMs: number, packageExpiresAt: string): string {
  return new Date(Math.min(Date.parse(nowIso) + ttlMs, Date.parse(packageExpiresAt) - 1000)).toISOString();
}
export interface ContinuationDeps {
  readonly core: CoreValue; readonly kernel: ExecutionKernel; readonly evidence: EvidenceService; readonly attempts: AttemptService;
  readonly budget: BudgetService; readonly gate: ExecutionGate; readonly agents: AgentOrchestrator; readonly registry: AgentRegistry;
  readonly permissions: RolePermissionService; readonly sources: ContextSourceService; readonly assembler: ContextAssembler;
  readonly handoffs: HandoffService; readonly invocations: RoleInvocationService; readonly delivery: HandoffDeliveryService;
  readonly results: CrossRoleResultSets; readonly engine: EventEngine; readonly security: RuntimeSecurity;
  readonly formal?: FormalAcceptancePort;
  /** Durable single-owner lease. When bound, only the current owner may pump,
   * block, close Sessions or release Fences. */
  readonly hostLease?: { readonly isHeld: () => boolean; readonly status: () => Readonly<Record<string, unknown>> };
  /** Independent process liveness used only by the approved recovery policy. */
  readonly processCheck?: (pid: number, startedAt: string | null) => Promise<'ALIVE' | 'EXITED' | 'UNKNOWN'>;
}
export interface WorktreeStatus { readonly taskId: string; readonly taskKey: string; readonly attemptId: string; readonly path: string; readonly branch: string; readonly baseCommit: string; readonly commit: string | null }
export interface ExecutionWindow { readonly taskId: string; readonly taskKey: string; readonly startedAt: string; readonly endedAt: string }
export interface ContinuationStatus {
  readonly active: boolean; readonly running: boolean; readonly paused: boolean; readonly currentTaskId: string | null;
  readonly activeTaskIds: readonly string[]; readonly maxConcurrentTasks: number;
  readonly readyTaskIds: readonly string[]; readonly completedTaskIds: readonly string[]; readonly blockedTaskIds: readonly string[];
  readonly lastError: string | null; readonly promptsIssued: number; readonly currentStep?: string;
  readonly worktrees: readonly WorktreeStatus[]; readonly integration: IntegrationStatus | null;
  readonly executionWindows: readonly ExecutionWindow[];
  readonly parallelDegradations: readonly string[];
  readonly repairsIssued: number; readonly humanActionsOpen: number; readonly planSwitchPending: boolean;
  readonly cost: CostSchedulingStatus | null;
  readonly planning: { readonly mode: PlanningPolicy['mode']; readonly planReuses: number; readonly planningPasses: number; readonly pmInvocations: number; readonly plannerInvocations: number };
  readonly progress: { readonly evaluated: number; readonly noProgressDetected: number; readonly lastVerdict: string | null };
  readonly continuation: { readonly rounds: number; readonly stalled: number; readonly lastStopReason: string | null };
  readonly recovery: { readonly automatic: number; readonly lastRefusal: string | null };
}
type RoleKey = 'pm' | 'planner' | 'builder' | 'reviewer';
const permissionFor = (role: RoleKey): 'READ_PROJECT_CONTEXT' | 'SUBMIT_TASK_RESULT' | 'REVIEW_MILESTONE' =>
  role === 'builder' ? 'SUBMIT_TASK_RESULT' : role === 'reviewer' ? 'REVIEW_MILESTONE' : 'READ_PROJECT_CONTEXT';
interface HandoffInput { readonly id: string; readonly source: RoleKey; readonly target: RoleKey; readonly task: Task; readonly scope: RoleScope; readonly evidenceIds: readonly string[]; readonly escalate: boolean; readonly round: string }

/** Deterministic continuation over the existing durable control plane. Ready work is
 * read from Core, committed events wake the worker, and every step reuses the
 * existing Handoff, Role Invocation, Agent Adapter, Evidence Gate, Budget and Fence.
 * It adds no queue, event engine, budget ledger or task state machine. */
export class TaskContinuationDriver {
  private active = false; private running = false; private currentTaskId: string | null = null; private lastError: string | null = null;
  private prompts = 0;
  private planReuses = 0; private planningPasses = 0; private pmInvocations = 0; private plannerInvocations = 0;
  private progressEvaluated = 0; private noProgressDetected = 0; private lastProgressVerdict: string | null = null;
  private continuationRounds = 0; private continuationStalls = 0; private lastStopReason: string | null = null;
  private currentStep = '';
  /** Tasks waiting out a provider limit; the scan loop is the only scheduler. */
  private readonly deferredUntil = new Map<string, number>();
  private deferralsLoaded = false;
  /** Tasks whose review continued from a previously collected result. */
  private reviewReuses = 0;
  readonly worktrees: GitWorktreeService | null;
  readonly integration: GitIntegrationCoordinator | null;
  readonly humanActions: HumanActionService;
  readonly repairs: RepairLedger;
  readonly coordination: ProjectCoordinator;
  readonly cost: CostSchedulingService | null;
  readonly recovery: EvidenceBasedRecoveryService | null;
  private recovered = 0;
  private readonly activeTaskIds = new Set<string>();
  private readonly worktreeBindings = new Map<string, WorktreeBinding>();
  private readonly worktreeResults = new Map<string, { commit: string }>();
  private readonly windows = new Map<string, { taskKey: string; startedAt: string; endedAt: string | null }>();
  private readonly degradationReasons: string[] = [];
  constructor(readonly deps: ContinuationDeps, readonly config: ContinuationConfig) {
    ContinuationConfigSchema.parse(config);
    if (config.maxConcurrentTasks > 1) ensure(config.worktrees, 'AUTONOMY_PARALLEL_WORKTREES', 'Parallel Tasks require an approved Worktree configuration');
    if (config.integration) ensure(config.worktrees, 'AUTONOMY_INTEGRATION_WORKTREES', 'Git integration requires a Worktree configuration');
    this.worktrees = config.worktrees ? new GitWorktreeService({ kernel: deps.kernel, evidence: deps.evidence, workspaces: deps.agents.workspaces, agents: deps.agents }, config.worktrees, config.projectId) : null;
    const worktreeService = this.worktrees;
    this.integration = worktreeService && config.integration ? new GitIntegrationCoordinator({ core: deps.core, kernel: deps.kernel, evidence: deps.evidence, security: deps.security, worktrees: worktreeService, agents: deps.agents, ...(deps.formal ? { formal: deps.formal } : {}) }, config.integration, config.projectId, config.planId) : null;
    this.humanActions = new HumanActionService({ kernel: deps.kernel, evidence: deps.evidence });
    this.repairs = new RepairLedger(deps.kernel, deps.evidence, config.repair ?? DEFAULT_REPAIR_POLICY, this.humanActions);
    this.coordination = new ProjectCoordinator({ core: deps.core, kernel: deps.kernel, evidence: deps.evidence, attempts: deps.attempts, gate: deps.gate, humanActions: this.humanActions, repair: this.repairs, budget: deps.budget, config: { projectId: config.projectId, planId: config.planId, repair: config.repair ?? DEFAULT_REPAIR_POLICY } });
    this.recovery = config.recovery && deps.processCheck && worktreeService
      ? new EvidenceBasedRecoveryService({
          core: deps.core, kernel: deps.kernel, evidence: deps.evidence, attempts: deps.attempts, agents: deps.agents,
          worktrees: worktreeService, operations: deps.agents.operations, projectId: config.projectId, planId: config.planId,
          policy: config.recovery, processCheck: deps.processCheck,
        })
      : null;
    this.cost = config.costScheduling?.enabled ? new CostSchedulingService({
      kernel: deps.kernel, budget: deps.budget, engine: deps.engine, humanActions: this.humanActions,
      budgetAccountIds: [config.roles.pm.budgetAccountId, config.roles.planner.budgetAccountId, config.roles.builder.budgetAccountId, config.roles.reviewer.budgetAccountId],
      projectId: config.projectId, config: config.costScheduling,
    }) : null;
  }
  status(): ContinuationStatus {
    const version = this.activeVersion(); const tasks = version ? this.deps.core.tasks(version.id) : [];
    const bindings = [...this.worktreeBindings.values()];
    return {
      active: this.active, running: this.running, paused: !this.securityAllows(), currentTaskId: this.currentTaskId,
      activeTaskIds: [...this.activeTaskIds], maxConcurrentTasks: this.config.maxConcurrentTasks,
      readyTaskIds: tasks.filter(t => t.status === 'READY').map(t => t.id),
      completedTaskIds: tasks.filter(t => t.status === 'COMPLETED').map(t => t.id),
      blockedTaskIds: tasks.filter(t => ['BLOCKED', 'FAILED', 'CANCELLED'].includes(t.status)).map(t => t.id),
      lastError: this.lastError, promptsIssued: this.prompts, currentStep: this.currentTaskId ? this.currentStep : '',
      worktrees: bindings.map(binding => ({ taskId: binding.taskId, taskKey: binding.taskKey, attemptId: binding.attemptId, path: binding.worktreePath, branch: binding.branch, baseCommit: binding.baseCommit, commit: this.worktreeResults.get(binding.attemptId)?.commit ?? this.worktrees?.resultFor(binding.attemptId)?.commit ?? null })),
      integration: this.integration?.status() ?? null,
      executionWindows: [...this.windows].filter(([, window]) => window.endedAt !== null).map(([taskId, window]) => ({ taskId, taskKey: window.taskKey, startedAt: window.startedAt, endedAt: window.endedAt! })),
      parallelDegradations: [...this.degradationReasons],
      repairsIssued: this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'AUTONOMY_REPAIR').length),
      humanActionsOpen: this.humanActions.list(this.config.projectId).filter(view => view.status === 'OPEN').length,
      planSwitchPending: !!version && planDrainRequested(this.deps.kernel, this.deps.evidence, version.id),
      cost: this.cost?.status(Date.parse(this.deps.kernel.runtime.now())) ?? null,
      planning: { mode: this.config.planning.mode, planReuses: this.planReuses, planningPasses: this.planningPasses, pmInvocations: this.pmInvocations, plannerInvocations: this.plannerInvocations },
      progress: { evaluated: this.progressEvaluated, noProgressDetected: this.noProgressDetected, lastVerdict: this.lastProgressVerdict },
      continuation: { rounds: this.continuationRounds, stalled: this.continuationStalls, lastStopReason: this.lastStopReason },
      recovery: { automatic: this.recovered, lastRefusal: this.recovery?.refusal ?? null },
    };
  }
  start(): void { ensure(!this.active, 'CONTINUATION_RUNNING', 'Continuation driver already started'); this.active = true; this.wakeDriver(); }
  stop(): void { this.active = false; }
  private wakeDriver(): void { void this.pump().catch(error => { this.lastError = error instanceof Error ? error.message.slice(0, 400) : 'CONTINUATION_ERROR'; }); }
  private securityAllows(): boolean { if (this.deps.hostLease && !this.deps.hostLease.isHeld()) { this.lastError = 'HOST_LEASE_LOST'; return false; } try { return this.deps.security.check(this.config.projectId, 'HOST_PAUSE').allowed; } catch { return false; } }
  private activeVersion() {
    try {
      const plan = this.deps.core.getPlan(this.config.planId);
      ensure(plan.activeVersionId, 'INACTIVE_PLAN', 'No active plan version');
      const version = this.deps.core.getVersion(plan.activeVersionId);
      ensure(plan.projectId === this.config.projectId && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && this.deps.kernel.runtime.hash(version.snapshot) === version.contentHash, 'INACTIVE_PLAN', 'Approved current plan required');
      return version;
    } catch { return null; }
  }
  /** Role permissions are versioned contracts. The latest approved version of the
   * same role governs, exactly as the Role Permission service already enforces;
   * a newer version must still name every Task and Alias it authorizes. */
  private role(role: RoleKey) {
    const budget = this.config.roles[role], configured = this.deps.registry.roleContract(budget.contractId);
    const latest = this.deps.registry.roleContractVersions(configured.role_id, configured.project_id).at(-1) ?? configured;
    return { contract: latest, budgetAccountId: budget.budgetAccountId };
  }
  private unknownOperation(attemptId: string): boolean {
    return this.deps.kernel.store.atomic(tx => tx.list('external_operations').filter(o => o.attemptId === attemptId).some(o => ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'UNKNOWN', 'RECONCILING', 'MANUAL_REVIEW'].includes(o.status)));
  }
  private budgetBlocked(): boolean {
    return (['pm', 'planner', 'builder', 'reviewer'] as const).some(role => this.deps.budget.balance(this.config.roles[role].budgetAccountId).blocked);
  }
  /** First Ready task in approved snapshot order, or a task with a durable attempt to resume. */
  private nextCandidate(handled: ReadonlySet<string>): { task: Task; resume: boolean } | null {
    if (!this.securityAllows()) { this.lastError = 'PROJECT_PAUSED'; return null; }
    const version = this.activeVersion(); if (!version) { this.lastError = 'INACTIVE_PLAN'; return null; }
    // A requested plan switch stops new starts for the outgoing version. Only the
    // trusted drain/activation path may move the project to the next version.
    if (planDrainRequested(this.deps.kernel, this.deps.evidence, version.id)) { this.lastError = 'PLAN_DRAIN_IN_PROGRESS'; return null; }
    const plan = this.deps.core.getPlan(this.config.planId), run = this.deps.core.getRun(plan.runId);
    if (run.state !== 'ACTIVE') { this.lastError = 'RUN_INACTIVE'; return null; }
    const tasks = this.deps.core.tasks(version.id), heads = this.deps.kernel.store.atomic(tx => tx.list('execution_heads'));
    const order = new Map(version.snapshot.tasks.map((spec, index) => [spec.key, index]));
    for (const task of [...tasks].sort((a, b) => (order.get(a.spec.key) ?? 0) - (order.get(b.spec.key) ?? 0))) {
      if (handled.has(task.id)) continue;
      const deferredUntil = this.deferredUntil.get(task.id);
      if (deferredUntil && deferredUntil > Date.now()) { this.lastError = `PROVIDER_DEFERRED:${task.spec.key}:until=${new Date(deferredUntil).toISOString()}`; continue; }
      const head = heads.find(h => h.taskId === task.id);
      if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(task.status)) {
        if (!head) continue;
        if (this.unknownOperation(head.attemptId)) { this.lastError = 'UNKNOWN_OPERATION_REQUIRES_RECONCILIATION'; continue; }
        return { task, resume: true };
      }
      if (task.status !== 'READY') continue;
      if (head && !['FAILED', 'INTERRUPTED', 'CANCELLED', 'UNKNOWN'].includes(this.deps.attempts.get(head.attemptId).status)) continue;
      if (!dependenciesSatisfied(task, tasks, version.snapshot.dependencies)) continue;
      if (this.budgetBlocked()) { this.lastError = 'BUDGET_BLOCKED'; continue; }
      return { task, resume: false };
    }
    return null;
  }
  private tickAll(): void { while (this.deps.engine.tick('auto-continuation') > 0) { } }
  private advanceIntegration(): void {
    if (!this.integration) return;
    try { this.integration.advance(); } catch (error) { this.lastError = `INTEGRATION:${error instanceof Error ? error.message.slice(0, 300) : 'ERROR'}`; }
    this.tickAll();
  }
  /** Base commit for a fresh Task worktree. Later Tasks branch from the exact
   * integrated baseline of all approved predecessors, never from a stale root. */
  private baseFor(task: Task, attemptId?: string): string | null {
    if (!this.worktrees) return null;
    const binding = attemptId ? this.worktrees.bindingFor(attemptId) : null;
    if (binding) return binding.baseCommit;
    if (!this.integration) return this.config.worktrees!.baseCommit;
    const version = this.activeVersion(); if (!version) { this.lastError = 'INACTIVE_PLAN'; return null; }
    const required = [...version.snapshot.dependencies.filter(edge => edge.successor === task.spec.key).map(edge => edge.predecessor)];
    if (required.length && !required.every(key => this.integration!.isMergedTask(key))) { this.lastError = `INTEGRATION_BASE_UNAVAILABLE:${task.spec.key}`; return null; }
    // A Task without approved predecessors still starts from the latest trusted
    // integrated baseline, so a new PlanVersion never merges unrelated history.
    return this.integration.currentHead() ?? this.config.worktrees!.baseCommit;
  }
  private noteDegradation(a: Task, b: Task, reasons: readonly string[]): void {
    const reason = `${a.spec.key}/${b.spec.key}: ${reasons.join('; ')}`.slice(0, 400);
    if (!this.degradationReasons.includes(reason)) this.degradationReasons.push(reason);
  }
  private launch(task: Task): Promise<{ task: Task; outcome: 'COMPLETED' | 'BLOCKED' | 'UNKNOWN'; error: unknown }> {
    this.activeTaskIds.add(task.id); this.currentTaskId = [...this.activeTaskIds][0] ?? null;
    const startedAt = new Date().toISOString(); this.windows.set(task.id, { taskKey: task.spec.key, startedAt, endedAt: null });
    return (async () => {
      try {
        const outcome = await this.executeTask(task);
        return { task, outcome, error: null };
      } catch (error) { return { task, outcome: 'BLOCKED' as const, error }; }
      finally {
        const window = this.windows.get(task.id); if (window) window.endedAt = new Date().toISOString();
        this.activeTaskIds.delete(task.id); this.currentTaskId = [...this.activeTaskIds][0] ?? null;
      }
    })();
  }
  async pump(): Promise<number> {
    if (this.deps.hostLease && !this.deps.hostLease.isHeld()) { this.lastError = 'HOST_LEASE_LOST'; return 0; }
    if (!this.active || this.running) return 0;
    if (!this.deferralsLoaded) { this.deferralsLoaded = true; this.loadDeferrals(); }
    this.running = true; let progressed = 0;
    try {
      if (this.recovery) {
        try { const recovered = await this.recovery.scan(); if (recovered > 0) { this.recovered += recovered; this.lastError = null; } }
        catch (error) { this.lastError = `RECOVERY:${error instanceof Error ? error.message.slice(0, 300) : 'ERROR'}`; }
      }
      await this.deps.invocations.resumePending();
      this.tickAll();
      try { this.coordination.materialize(); } catch (error) { this.lastError = `COORDINATION:${error instanceof Error ? error.message.slice(0, 300) : 'ERROR'}`; }
      this.advanceIntegration();
      const handled = new Set<string>();
      const running = new Map<string, { task: Task; promise: Promise<{ task: Task; outcome: 'COMPLETED' | 'BLOCKED' | 'UNKNOWN'; error: unknown }> }>();
      for (let pass = 0; pass < 128; pass++) {
        for (;;) {
          if (running.size >= this.config.maxConcurrentTasks) break;
          const candidate = this.nextCandidate(new Set([...handled, ...running.keys()])); if (!candidate) break;
          if (!candidate.resume && this.costGate(candidate.task) === 'HOLD') { handled.add(candidate.task.id); continue; }
          const base = this.worktrees ? this.baseFor(candidate.task, candidate.resume ? this.headAttemptId(candidate.task) : undefined) : null;
          if (this.worktrees && base === null) { handled.add(candidate.task.id); break; }
          if (this.worktrees && running.size > 0) {
            const planned = this.worktrees.assessmentContract(candidate.task, base ?? this.config.worktrees!.baseCommit);
            const bad = [...running.values()].map(item => {
              const activeBase = this.baseFor(item.task, this.headAttemptId(item.task)) ?? this.config.worktrees!.baseCommit;
              return this.worktrees!.assess(planned, this.worktrees!.assessmentContract(item.task, activeBase));
            }).find(decision => decision.decision !== 'PARALLEL_ELIGIBLE');
            if (bad) { this.noteDegradation(candidate.task, [...running.values()][0]!.task, bad.reasons); break; }
          }
          handled.add(candidate.task.id);
          const promise = this.launch(candidate.task);
          running.set(candidate.task.id, { task: candidate.task, promise });
        }
        if (!running.size) break;
        const settled = await Promise.race([...running.values()].map(item => item.promise));
        running.delete(settled.task.id); progressed++;
        if (settled.outcome === 'UNKNOWN') this.lastError = 'UNKNOWN_OPERATION_REQUIRES_RECONCILIATION';
        else if (settled.outcome === 'BLOCKED') {
          const code = (settled.error as { code?: string } | null)?.code;
          const message = settled.error instanceof Error ? settled.error.message : '';
          const diag = code === 'STALE_CONTEXT_SOURCE' ? ` diag=${this.contextDiagnostics()}` : '';
          if (settled.error) {
            this.lastError = code ? `${code}:${message} [step=${this.currentStep}]${diag}`.slice(0, 400) : (message.slice(0, 400) || 'CONTINUATION_ERROR');
            // A temporary provider limit keeps the Task, Attempt, Worktree and
            // Evidence: it is deferred with a trusted wake-up instead of failed.
            if (code === 'PROVIDER_RATE_LIMITED') {
              const attemptId = this.deps.kernel.store.atomic(tx => tx.list('execution_heads').find(h => h.taskId === settled.task.id)?.attemptId ?? null);
              try {
                if (attemptId) this.defer(settled.task, attemptId, Date.now() + Math.max(1000, (settled.error as { retryAfterMs?: number }).retryAfterMs ?? 60000), message || 'Provider temporary rate limit');
                else this.block(settled.task, 'Continuation step failed: PROVIDER_RATE_LIMITED');
              }
              catch (error) { this.lastError = `DEFER_FAILED:${error instanceof Error ? error.message.slice(0, 300) : 'ERROR'}`; }
            }
            // CREATING is transient: another writer owns the Session creation.
            // Do not fail its Attempt or block the Task from this Host.
            else if (code !== 'SESSION_CREATING') {
              try { this.block(settled.task, `Continuation step failed: ${code ?? 'UNEXPECTED'}`); }
              catch (error) { this.lastError = `BLOCK_FAILED:${error instanceof Error ? error.message.slice(0, 300) : 'ERROR'}`; }
            }
          } else this.lastError = `TASK_BLOCKED:${settled.task.spec.key}`;
        } // A successful sibling never erases another Task's UNKNOWN or failure state.
        if (!running.size) this.advanceIntegration();
      }
      this.advanceIntegration();
      return progressed;
    } finally { this.running = false; }
  }
  private headAttemptId(task: Task): string | undefined {
    return this.deps.kernel.store.atomic(tx => tx.list('execution_heads').find(head => head.taskId === task.id)?.attemptId);
  }
  /** A HOLD never creates an Attempt, Session, Worktree or paid Operation. */
  private costGate(task: Task): 'START' | 'HOLD' {
    if (!this.cost) return 'START';
    const gate = this.cost.gate(task, { nowMs: Date.parse(this.deps.kernel.runtime.now()), roleRoutingAvailable: this.routingAvailable() });
    if (gate.action === 'START') return 'START';
    if (gate.decision) this.lastError = `COST_HOLD:${gate.decision.type}:${task.spec.key}`;
    return 'HOLD';
  }
  private routingAvailable(): boolean {
    const profileId = this.config.costScheduling?.modelProfileId;
    if (!profileId) return true;
    try { return (['pm', 'planner', 'builder', 'reviewer'] as RoleKey[]).every(role => this.role(role).contract.model_routing_policy.allowed_profile_ids.includes(profileId)); }
    catch { return false; }
  }

  private stableId(label: string, ...parts: readonly string[]): string {
    const h = this.deps.kernel.runtime.hash({ label, parts });
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  private aliasFor(task: Task): string { return this.worktrees?.aliasFor(task) ?? this.config.workspaceAlias; }
  private scopeFor(task: Task, attempt: TaskAttempt): RoleScope {
    return { project_id: task.projectId, plan_version_id: task.planVersionId, task_id: task.id, attempt_id: attempt.id, execution_generation: attempt.executionGeneration, workspace_alias: this.aliasFor(task) };
  }
  private ensureAttempt(task: Task): TaskAttempt {
    const head = this.deps.kernel.store.atomic(tx => tx.list('execution_heads').find(h => h.taskId === task.id));
    if (head) {
      const current = this.deps.attempts.get(head.attemptId);
      if (!['FAILED', 'INTERRUPTED', 'CANCELLED', 'UNKNOWN', 'SUCCEEDED'].includes(current.status)) return current;
    }
    const attempts = this.deps.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === task.id));
    ensure(attempts.length < (this.config.repair ?? DEFAULT_REPAIR_POLICY).maxAttemptsPerTask, 'AUTONOMY_ATTEMPT_LIMIT', `Task ${task.spec.key} reached the configured Attempt limit`);
    const generation = (head?.generation ?? 0) + 1;
    return this.deps.attempts.create(task.id, 'builder', `auto/attempt/${task.id}/${generation}`);
  }
  private ensureBaseSources(scope: RoleScope, task: Task): void {
    const base = { project_id: scope.project_id, plan_version_id: scope.plan_version_id, task_id: scope.task_id, attempt_id: scope.attempt_id, execution_generation: scope.execution_generation, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
    // Task/Attempt rows advance on every lifecycle transition. A source key that
    // ignores rowVersion would soon point at stale content, so the current version
    // is part of the key and the latest publication supersedes older observations.
    const versions = this.deps.kernel.store.atomic(tx => ({
      plan: String(tx.repositories.versions.get(scope.plan_version_id).rowVersion),
      task: String(tx.repositories.tasks.get(scope.task_id).rowVersion),
      attempt: String(tx.get('task_attempts', scope.attempt_id!).rowVersion),
    }));
    const key = (suffix: string) => `auto/source/${scope.attempt_id}/${suffix}`;
    this.deps.sources.register({ ...base, context_type: 'EXECUTION', source_type: 'PLAN_VERSION', source_reference: { table: 'plan_versions', id: scope.plan_version_id }, authored_content: null }, key(`plan/${versions.plan}`));
    this.deps.sources.register({ ...base, context_type: 'EXECUTION', source_type: 'TASK', source_reference: { table: 'tasks', id: task.id }, authored_content: null }, key(`task/${versions.task}`));
    this.deps.sources.register({ ...base, context_type: 'EXECUTION', source_type: 'ATTEMPT', source_reference: { table: 'task_attempts', id: scope.attempt_id! }, authored_content: null }, key(`attempt/${versions.attempt}`));
  }
  private ensureEvidenceSource(scope: RoleScope, evidenceId: string): void {
    const evidence = this.deps.kernel.store.atomic(tx => tx.get('evidence_records', evidenceId));
    this.deps.sources.register({ project_id: scope.project_id, plan_version_id: scope.plan_version_id, task_id: scope.task_id, attempt_id: scope.attempt_id, execution_generation: scope.execution_generation, source_version: '1', sensitivity_level: 'PROJECT', expires_at: null, context_type: 'EVIDENCE', source_type: 'EVIDENCE', source_reference: { table: 'evidence_records', id: evidence.id }, authored_content: null }, `auto/source/${scope.attempt_id}/${evidenceId}`);
  }
  private ensureIncidentSources(scope: RoleScope): void {
    for (const incident of this.deps.gate.incidents(scope.attempt_id!)) this.deps.sources.register({ project_id: scope.project_id, plan_version_id: scope.plan_version_id, task_id: scope.task_id, attempt_id: scope.attempt_id, execution_generation: scope.execution_generation, source_version: '1', sensitivity_level: 'PROJECT', expires_at: null, context_type: 'EXECUTION', source_type: 'INCIDENT', source_reference: { table: 'incident_contexts', id: incident.id }, authored_content: null }, `auto/source/${scope.attempt_id}/${incident.id}`);
  }
  private assemble(role: RoleKey, scope: RoleScope, task: Task, evidenceIds: readonly string[], round: string) {
    this.ensureBaseSources(scope, task); this.ensureIncidentSources(scope);
    for (const id of evidenceIds) this.ensureEvidenceSource(scope, id);
    const optional = this.deps.sources.list(scope).map(source => source.id);
    return this.deps.assembler.assemble({ role_contract_id: this.role(role).contract.id, scope, token_budget: this.config.tokenBudget, required_context_ids: [], optional_context_ids: optional, required_evidence_ids: evidenceIds }, `auto/context/${scope.attempt_id}/${role}/${round}/${evidenceIds.join(',')}`);
  }
  private ensureHandoff(input: HandoffInput): AgentHandoffContract {
    const existing = this.deps.kernel.store.atomic(tx => tx.list('handoff_contracts').find(h => h.id === input.id));
    if (existing) return existing;
    const pkg = this.assemble(input.target, input.scope, input.task, input.evidenceIds, input.round);
    const source = this.role(input.source), target = this.role(input.target);
    const deadline = new Date(Math.min(Date.parse(this.deps.kernel.runtime.now()) + this.config.handoffTtlMs, Date.parse(pkg.expires_at) - 1000)).toISOString();
    return this.deps.handoffs.register({
      handoff_id: input.id, project_id: input.scope.project_id, source_role: source.contract.role_id, target_role: target.contract.role_id,
      source_role_contract_id: source.contract.id, target_role_contract_id: target.contract.id,
      task_id: input.task.id, attempt_id: input.scope.attempt_id!, plan_version_id: input.scope.plan_version_id, execution_generation: input.scope.execution_generation,
      context_package_id: pkg.id, escalation_reason: input.escalate ? 'COMPLEX_INCIDENT' : null, required_artifacts: [...input.evidenceIds],
      expected_outputs: [...input.task.spec.expectedOutputs], acceptance_conditions: [...input.task.spec.requiredChecks], deadline,
      budget_scope: { account_id: target.budgetAccountId, max_cost: input.target === 'builder' ? 0 : this.config.modelEstimatedCost },
      permission_scope: [permissionFor(input.target)], handoff_status: 'VALIDATED', idempotency_key: input.id,
    }, `auto/handoff/${input.id}`);
  }
  private options(target: RoleKey, sourceInvocation?: string): HandoffDeliveryOptions {
    return { dispatch_protocol: 'ATOMIC_V1', estimated_cost: target === 'builder' ? 0 : this.config.modelEstimatedCost, source_authorization_reference: this.config.planId, max_output_tokens: this.config.maxOutputTokens, timeout_ms: this.config.timeoutMs, ...(target === 'planner' || target === 'reviewer' ? { reason: 'HUMAN_REQUEST' as const } : {}), ...(sourceInvocation ? { source_invocation_id: sourceInvocation } : {}) };
  }
  private async deliver(handoff: AgentHandoffContract, target: RoleKey, sourceInvocation?: string) {
    const projectId = handoff.project_id, options = this.options(target, sourceInvocation), invocationId = this.deps.delivery.invocationId(handoff.id);
    if (this.deps.kernel.store.atomic(tx => !tx.repositories.receipts.get(`role-invocation/${invocationId}`))) this.prompts++;
    this.deps.delivery.request(handoff.id, projectId, options, `auto/request/${handoff.id}`);
    while (this.deps.engine.tick('auto-continuation') > 0) { }
    await this.deps.delivery.pump();
    await this.deps.invocations.resumePending();
    if (!this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(`role-invocation/${invocationId}`))) {
      // The pump records a refused delivery instead of throwing; run the explicit
      // delivery path so the real preflight reason is visible to the driver.
      await this.deps.delivery.dispatch(handoff.id, projectId, options, `auto/dispatch/${handoff.id}`);
    }
    return this.deps.invocations.get(invocationId, projectId);
  }
  private async invokeDirect(role: 'pm', invocationId: string, scope: RoleScope, task: Task) {
    if (this.deps.kernel.store.atomic(tx => !tx.repositories.receipts.get(`role-invocation/${invocationId}`))) {
      this.prompts++;
      const pkg = this.assemble(role, scope, task, [], '0');
      // A context package has its own lifetime (source expiries and the assembly
      // TTL). The invocation deadline must be derived from the package that was
      // just assembled, never from a previous attempt's or generation's bound.
      const deadline = clampInvocationDeadline(this.deps.kernel.runtime.now(), this.config.handoffTtlMs, pkg.expires_at);
      ensure(deadline > this.deps.kernel.runtime.now(), 'INVOCATION_DEADLINE', 'Context package expires before the role invocation can start');
      await this.deps.invocations.invoke({ invocation_id: invocationId, dispatch_protocol: 'ATOMIC_V1', scope, role_contract_id: this.role(role).contract.id, context_package_id: pkg.id, budget_account_id: this.role(role).budgetAccountId, estimated_cost: this.config.modelEstimatedCost, source_authorization_reference: scope.plan_version_id, deadline, max_output_tokens: this.config.maxOutputTokens, timeout_ms: this.config.timeoutMs }, `auto/${role}/${scope.attempt_id}`);
    } else await this.deps.invocations.resumePending();
    return this.deps.invocations.get(invocationId, scope.project_id);
  }
  private collect(attemptId: string): void { while (this.deps.engine.tick('auto-continuation') > 0) { } this.deps.agents.pump(false); void attemptId; }
  private latestResultSet(attemptId: string, parent: string | null) {
    return this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.attemptId === attemptId && record.evidenceType === 'ROLE_RESULT_SET').filter(record => z.object({ parent_result_set_id: Id.nullable() }).safeParse(this.deps.evidence.inspect(record).content).data?.parent_result_set_id === parent).at(-1) ?? null);
  }
  /** A Reviewer must receive the artifacts, manifest, test reports and quiescence
   * the ResultSet binds, not only its metadata. Without them every review is
   * uninformed and returns REQUEST_CHANGES over evidence it never saw. */
  private reviewContextIds(resultSetId: string): string[] {
    try {
      const record = this.deps.kernel.store.atomic(tx => tx.get('evidence_records', resultSetId));
      const parsed = ResultSetSchema.safeParse(this.deps.evidence.inspect(record).content);
      if (!parsed.success) return [resultSetId];
      const set = parsed.data;
      return [...new Set([resultSetId, ...set.artifact_evidence_ids, set.manifest_evidence_id, ...set.test_evidence_ids, set.quiescent_evidence_id])];
    } catch { return [resultSetId]; }
  }
  private ensureResultSet(input: { invocationId: string; projectId: string; attemptId: string; operationId: string; parent: string | null }, task: Task) {    const existing = this.latestResultSet(input.attemptId, input.parent); if (existing) return existing;
    const records = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.attemptId === input.attemptId && (record.operationId === input.operationId || record.operationId === null)));
    const artifacts = records.filter(record => record.evidenceType === 'FILE_ARTIFACT' && record.operationId === input.operationId);
    ensure(artifacts.length > 0, 'AUTONOMY_ARTIFACT_MISSING', 'Builder produced no collected artifact');
    const manifest = records.filter(record => record.evidenceType === 'FILE_MANIFEST').at(-1);
    ensure(manifest, 'AUTONOMY_MANIFEST_MISSING', 'Authorized collector did not record a manifest');
    const digest = this.deps.kernel.runtime.hash(artifacts.map(record => ({ id: record.id, hash: record.contentHash })).sort((a, b) => a.id.localeCompare(b.id)));
    const root = this.deps.agents.workspaces.authorize(task.projectId, this.aliasFor(task));
    const files: FixedCheckFile[] = artifacts.map(record => {
      const inspected = this.deps.evidence.inspect(record);
      const body = z.object({ runtimeSource: z.object({ name: z.string() }) }).safeParse(inspected.content);
      return { root, snapshotPath: body.success ? body.data.runtimeSource.name : '' };
    });
    const tests: string[] = [];
    for (const checkId of task.spec.requiredChecks) {
      const result = executeFixedCheck(checkId, files);
      if (!result.supported) throw Object.assign(new Error(`Check ${checkId} has no deterministic executor in this phase`), { code: 'AUTONOMY_CHECK_UNSUPPORTED' });
      const report = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'fake-test-runner').record({ attemptId: input.attemptId, operationId: input.operationId, evidenceType: 'TEST_REPORT', content: { checkId, passed: result.passed, snapshotDigest: digest, exitCode: result.exitCode, detail: result.detail } }, `auto/check/${input.attemptId}/${input.operationId}/${checkId}`);
      this.deps.evidence.verify(report.id); tests.push(report.id);
    }
    return this.deps.results.create({ invocation_id: input.invocationId, project_id: input.projectId, artifact_evidence_ids: artifacts.map(record => record.id), manifest_evidence_id: manifest.id, test_evidence_ids: tests, parent_result_set_id: input.parent }, `auto/result/${input.attemptId}/${input.parent ?? 'root'}`);
  }
  private reviewEvidence(view: ReturnType<RoleInvocationService['get']>): string {
    return z.object({ model_response_evidence_id: Id }).parse(view.receipt).model_response_evidence_id;
  }
  private closeAttemptSession(attemptId: string): void {
    if (this.deps.hostLease && !this.deps.hostLease.isHeld()) return;
    void this.closeSessionByKey(`auto/builder-session/${attemptId}`, attemptId).catch(() => { /* The Attempt is terminal; a close observation stays auditable. */ });
  }
  /** Closes the exact Builder Session before collection: the gate requires a
   * quiescent protocol observation, while continuation turns share it. */
  private async closeSessionByKey(key: string, attemptId: string): Promise<void> {
    if (this.deps.hostLease && !this.deps.hostLease.isHeld()) return;
    const session = this.deps.agents.store.atomic(tx => tx.agentList('agent_sessions').find(s => s.creationKey === key) ?? tx.agentList('agent_sessions').find(s => s.creationKey === `auto/builder-session/${attemptId}`) ?? null);
    if (session && session.status === 'OPEN') { await this.deps.agents.closeSession(session.id, session.projectId); }
  }
  private async ensureBuilderSession(task: Task, profileId: string, attempt: TaskAttempt, sessionKey = `auto/builder-session/${attempt.id}`) {
    // The trusted Attempt scope lets an isolated adapter issue one gateway
    // credential and one DSH process for this Session only.
    // One Session per Attempt: later Builder invocations (continuation or repair)
    // reuse this exact key, so a Task never gets two DSH processes.
    let session = await this.deps.agents.createSession(task.projectId, profileId, this.aliasFor(task), sessionKey, {
      projectId: task.projectId, planVersionId: task.planVersionId, taskId: task.id, attemptId: attempt.id, executionGeneration: attempt.executionGeneration,
    });
    // Another writer may still be creating this exact Session. Wait for it to
    // become OPEN; never pass a null externalSessionId to attempts.start and
    // never treat a transient CREATING row as a failed Attempt.
    for (let wait = 0; wait < 50 && session.status === 'CREATING'; wait++) {
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      session = this.deps.agents.store.atomic(tx => tx.agentList('agent_sessions').find(item => item.id === session.id)) ?? session;
    }
    if (session.status === 'CREATING') throw Object.assign(new Error(`Builder Session ${session.id} is still CREATING`), { code: 'SESSION_CREATING' });
    const externalSessionId = session.externalSessionId;
    ensure(session.status === 'OPEN' && externalSessionId !== null, 'SESSION_NOT_OPEN', `Builder Session ${session.id} is ${session.status}`);
    if (attempt.status === 'CREATED') { const profile = this.deps.registry.profile(profileId); this.deps.attempts.start(attempt.id, profile.adapterType, externalSessionId, `auto/start/${attempt.id}`); }
    return session;
  }
  private async executeTask(task: Task): Promise<'COMPLETED' | 'BLOCKED' | 'UNKNOWN'> {
    const unsupported = task.spec.requiredChecks.filter(check => !isSupportedCheck(check));
    if (unsupported.length) throw Object.assign(new Error(`Unsupported checks: ${unsupported.join(',')}`), { code: 'AUTONOMY_CHECK_UNSUPPORTED' });
    if (!this.securityAllows()) { this.lastError = 'PROJECT_PAUSED'; return 'UNKNOWN'; }
    const attempt = this.ensureAttempt(task);
    if (this.worktrees) {
      const base = this.baseFor(task, attempt.id);
      ensure(base, 'INTEGRATION_BASE_UNAVAILABLE', `Approved predecessors of ${task.spec.key} are not integrated`);
      const binding = this.worktrees.provision(task, attempt, base);
      this.worktreeBindings.set(task.id, binding);
    }
    // A recovered Attempt may attach a Worktree that already contains real,
    // verified source changes. Pass their diff and the previous failing checks as
    // evidence instead of replaying the whole historical transcript.
    let resumeEvidenceId: string | null = null;
    if (this.worktrees) {
      const snapshot = this.worktrees.resumeSnapshot(attempt.id);
      if (snapshot && snapshot.paths.length) {
        const previous = this.deps.attempts.list(task.id).filter(item => item.attemptNumber < attempt.attemptNumber).at(-1) ?? null;
        const resumeEvidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'task-continuation-recovery').record({
          attemptId: attempt.id, operationId: null, evidenceType: 'WORKTREE_RESUME_SNAPSHOT',
          content: {
            ...snapshot, taskKey: task.spec.key, previousAttemptId: previous?.id ?? null,
            unknownOperations: previous ? this.deps.kernel.store.atomic(tx => tx.list('external_operations')
              .filter(operation => operation.attemptId === previous.id && ['UNKNOWN', 'MANUAL_REVIEW'].includes(operation.status))
              .map(operation => ({ id: operation.id, type: operation.operationType, status: operation.status, provider: operation.provider }))) : [],
            previousChecks: previous ? this.latestChecks(previous.id) : [],
            instruction: 'These are real uncommitted changes from a previous Attempt whose prompt outcome is unknown. They were preserved and verified inside the approved output paths. Inspect them, keep what is correct, and complete only the remaining work; do not redo or discard working changes.',
          },
        }, `auto/resume/${attempt.id}`);
        // Required handoff evidence must be integrity-verified before the Context
        // Assembler will accept it.
        this.deps.evidence.verify(resumeEvidence.id);
        resumeEvidenceId = resumeEvidence.id;
      }
    }
    const seed = this.stableId('seed', task.id, String(attempt.executionGeneration));
    const builderRole = this.role('builder');
    const profileId = builderRole.contract.execution_backend.kind === 'AGENT_ADAPTER' ? builderRole.contract.execution_backend.agent_profile_id : null;
    ensure(profileId, 'AUTONOMY_BUILDER_PROFILE', 'Approved Builder role requires an Agent profile');
    const handoffBuilder = this.stableId('handoff', seed, 'planner-builder', '0');
    await this.ensureBuilderSession(task, profileId, attempt);
    const current = this.deps.attempts.get(attempt.id), currentScope = this.scopeFor(task, current);
    if (!this.deps.gate.incidents(current.id).length) this.deps.gate.submit(current.id, 'Autonomous preflight observation', `auto/probe/${current.id}`, this.config.reviewTrustMode);
    // The approved Plan already fixes this Task's scope, deliverables and checks.
    // PM and Planner are consulted again only when the Task has to be replanned:
    // a later Attempt generation or the PER_TASK compatibility mode.
    const planning = this.config.planning;
    const reusePlan = planning.mode === 'APPROVED_PLAN_REUSE' && current.executionGeneration < planning.replanFromGeneration;
    let plannerSourceInvocation: string | undefined;
    if (reusePlan) {
      this.planReuses++;
      this.currentStep = `${task.spec.key}:plan-reuse`;
      const directive = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'task-continuation-planner').record({
        attemptId: current.id, operationId: null, evidenceType: 'PLAN_REUSE_DIRECTIVE',
        content: {
          taskKey: task.spec.key, planId: this.config.planId, planVersionId: task.planVersionId, executionGeneration: current.executionGeneration,
          requirementIds: task.spec.requirementIds, deliverables: task.spec.expectedOutputs, checks: task.spec.requiredChecks,
          reason: 'Approved PlanVersion already fixes this Task scope; no new PM/Planner pass was required',
        },
      }, `auto/plan-reuse/${current.id}`);
      this.deps.evidence.verify(directive.id);
    }
    else {
      this.planningPasses++;
      const pmInvocation = this.stableId('invocation', seed, 'pm');
      this.currentStep = `${task.spec.key}:pm`;
      this.pmInvocations++;
      const pmView = await this.invokeDirect('pm', pmInvocation, currentScope, task);
      if (pmView.operation?.status === 'UNKNOWN') return 'UNKNOWN';
      const handoffPlanner = this.stableId('handoff', seed, 'pm-planner', '0');
      this.currentStep = `${task.spec.key}:planner`;
      this.plannerInvocations++;
      const planner = this.ensureHandoff({ id: handoffPlanner, source: 'pm', target: 'planner', task, scope: currentScope, evidenceIds: [], escalate: true, round: '0' });
      const plannerView = await this.deliver(planner, 'planner', pmInvocation);
      if (plannerView.operation?.status === 'UNKNOWN') return 'UNKNOWN';
      ensure(plannerView.operation?.status === 'SUCCEEDED', 'AUTONOMY_PLANNER_INCOMPLETE', 'Planner invocation did not complete');
      plannerSourceInvocation = this.deps.delivery.invocationId(handoffPlanner);
    }
    // A Task whose pinned tests already passed only waits for its independent
    // review. Rebuilding it would re-spend a Builder Session and could discard a
    // valid snapshot; the review stage continues from the collected result.
    const pendingReview = this.pendingReview(task, current);
    let first: ReturnType<TaskContinuationDriver['ensureResultSet']>;
    let builderInvocation: string;
    if (pendingReview) {
      this.currentStep = `${task.spec.key}:review-resume`;
      this.reviewReuses++;
      first = pendingReview.resultSet;
      builderInvocation = pendingReview.invocationId;
    } else {
    this.currentStep = `${task.spec.key}:builder`;
    const builder = this.ensureHandoff({ id: handoffBuilder, source: 'planner', target: 'builder', task, scope: currentScope, evidenceIds: resumeEvidenceId ? [resumeEvidenceId] : [], escalate: false, round: '0' });
    let builderView = await this.deliver(builder, 'builder', plannerSourceInvocation);
    builderInvocation = this.deps.delivery.invocationId(handoffBuilder);
    let continuationRound = 0, stallSignature: string | null = null, stalled = 0;
    while (true) {
      if (builderView.operation?.status === 'UNKNOWN') return 'UNKNOWN';
      if (builderView.operation?.status !== 'SUCCEEDED') this.raiseProviderLimit(current.id);
      ensure(builderView.operation?.status === 'SUCCEEDED', 'AUTONOMY_BUILDER_INCOMPLETE', 'Builder operation did not complete');
      const stopReason = this.stopReasonOf(builderView);
      this.lastStopReason = stopReason;
      // Only output-limit terminations are continued. A normal end_turn or a
      // refusal/cancel is decided by the unchanged Task Gate or recovery path.
      if (!this.config.continuation.enabled || !stopReason || !LIMIT_STOP_REASONS.has(stopReason)) break;
      if (this.checksPassNow(task)) break;
      // A turn that ended at the model output limit is continued only inside the
      // same trusted Attempt, Session, Plan and generation.
      this.assertContinuationSafe(task, current, builderView);
      const digest = this.sourceDigest(task, current);
      const signature = `${stopReason}:${digest}`;
      stalled = signature === stallSignature ? stalled + 1 : 0;
      stallSignature = signature;
      if (stalled >= this.config.continuation.maxStalledContinuations) {
        this.recordContinuationStall(task, current, continuationRound, stopReason);
        return 'BLOCKED';
      }
      continuationRound++;
      this.continuationRounds++;
      this.currentStep = `${task.spec.key}:continue-${continuationRound}`;
      const directiveId = this.recordContinuationDirective(task, current, continuationRound, stopReason, builderInvocation);
      const handoffContinue = this.stableId('handoff', seed, 'builder-continue', String(continuationRound));
      const next = this.ensureHandoff({ id: handoffContinue, source: 'planner', target: 'builder', task, scope: currentScope, evidenceIds: [directiveId], escalate: false, round: `c${continuationRound}` });
      // The prior turn is settled and its Session stays open; releasing its writer
      // hold lets the same Session reacquire the workspace before the next prompt.
      this.deps.agents.releaseSettledWriterLease(builderView.operation.id);
      builderView = await this.deliver(next, 'builder');
      builderInvocation = this.deps.delivery.invocationId(next.id);
      if (builderView.operation?.status !== 'SUCCEEDED') {
        const queried = this.deps.delivery.query(next.id, task.projectId);
        const refusal = this.deps.core.events(task.id).filter(event => event.eventType === 'handoff.delivery_refused').at(-1)?.payload as { detail?: string } | undefined;
        throw Object.assign(new Error(`CONTINUATION_DELIVERY:${JSON.stringify({ operation: builderView.operation?.status ?? null, pending: builderView.pending ?? false, request_sent: queried.request_sent, acknowledged: queried.transport_acknowledged, handoff: queried.handoff.handoff_status, refusal: refusal?.detail ?? null })}`), { code: 'CONTINUATION_DELIVERY' });
      }
    }
    // The gate requires a confirmed quiescent protocol observation. All
    // continuation turns shared one Session; it closes exactly once here.
    await this.closeSessionByKey(`auto/builder-session/${current.id}`, current.id);
    this.currentStep = `${task.spec.key}:collect`;
    this.collect(current.id);
    ensure(this.artifactsForOperation(builderView.operation.id).length > 0, 'AUTONOMY_ARTIFACT_MISSING', 'Builder produced no collected artifact');
    first = this.ensureResultSet({ invocationId: builderInvocation, projectId: task.projectId, attemptId: current.id, operationId: builderView.operation.id, parent: null }, task);
    }
    const handoffReview1 = this.stableId('handoff', seed, 'builder-reviewer', '0');
    this.currentStep = `${task.spec.key}:review-1`;
    const review1 = this.ensureHandoff({ id: handoffReview1, source: 'builder', target: 'reviewer', task, scope: currentScope, evidenceIds: this.reviewContextIds(first.id), escalate: false, round: '0' });
    const review1View = await this.deliver(review1, 'reviewer', builderInvocation);
    if (review1View.operation?.status === 'UNKNOWN') return 'UNKNOWN';
    const review1Invocation = this.deps.delivery.invocationId(handoffReview1);
    const report1 = this.deps.results.review({ invocation_id: review1Invocation, project_id: task.projectId, result_set_id: first.id, provider_response_evidence_id: this.reviewEvidence(review1View) }, `auto/review/${current.id}/1`);
    this.currentStep = `${task.spec.key}:gate-1`;
    let gate = this.deps.gate.submit(current.id, 'Autonomous reviewed result', `auto/gate/${current.id}/1`, this.config.reviewTrustMode);
    let previous = first, reviewReportId = report1.id, reviewInvocation = review1Invocation, round = 0;
    while (gate.status !== 'ACCEPTED') {
      const verdict = this.repairs.decision(task);
      if (!verdict.allowed) {
        this.block(task, `Bounded repair unavailable (${verdict.reason} ${JSON.stringify(verdict.facts)}): ${gate.reasons.join('; ').slice(0, 400)}`);
        return 'BLOCKED';
      }
      // Deterministic progress review before any repair prompt is sent. Repeating
      // the same failure over an unchanged source tree is diagnosed, not resent.
      const observation = this.progressObservation(task, current, round, gate.reasons);
      const evaluation = evaluateProgress(loadProgressHistory(this.deps.kernel, this.deps.evidence, current.id), observation, this.config.progress ?? DEFAULT_PROGRESS_POLICY);
      const progressId = recordProgress(this.deps.evidence, task, observation, evaluation, `auto/progress/${current.id}/${round}`);
      this.progressEvaluated++; this.lastProgressVerdict = evaluation.verdict;
      if (evaluation.verdict === 'NO_PROGRESS') {
        this.noProgressDetected++;
        this.escalateNoProgress(task, current, round, gate.reasons, observation, evaluation, progressId);
        return 'BLOCKED';
      }
      round++;
      // The repair handoff carries concrete failure evidence, not the whole goal again.
      const directiveId = this.recordRepairDirective(task, current, round, gate.reasons, reviewReportId, observation, evaluation);
      // The repair is durably counted before any repair prompt is sent. A retried
      // pass reuses the same Evidence key, so a crash cannot double spend. The
      // invocation identities are part of the record so cost attribution never
      // depends on clock precision.
      const handoffPmRepair = this.stableId('handoff', seed, 'reviewer-pm', String(round));
      const handoffBuilderRepair = this.stableId('handoff', seed, 'pm-builder', String(round));
      const handoffReview = this.stableId('handoff', seed, 'builder-reviewer', String(round + 1));
      this.repairs.record(task, current.id, round, gate.reasons.join('; '), [reviewReportId, directiveId], [
        this.deps.delivery.invocationId(handoffPmRepair), this.deps.delivery.invocationId(handoffBuilderRepair), this.deps.delivery.invocationId(handoffReview),
      ]);
      this.coordination.recordRepair(task, current.id, round, { repairsUsed: verdict.facts.repairsUsed!, repairsAllowed: verdict.facts.repairsAllowed!, reason: gate.reasons.join('; ') });
      this.currentStep = `${task.spec.key}:pm-repair-${round}`;
      const pmRepair = this.ensureHandoff({ id: handoffPmRepair, source: 'reviewer', target: 'pm', task, scope: currentScope, evidenceIds: [reviewReportId], escalate: false, round: String(round) });
      const pmRepairView = await this.deliver(pmRepair, 'pm', reviewInvocation);
      if (pmRepairView.operation?.status === 'UNKNOWN') return 'UNKNOWN';
      ensure(pmRepairView.operation?.status === 'SUCCEEDED', 'AUTONOMY_PM_REPAIR_INCOMPLETE', 'PM repair invocation did not complete');
      this.currentStep = `${task.spec.key}:builder-repair-${round}`;
      const repairInvocation = this.deps.delivery.invocationId(handoffBuilderRepair);
      await this.ensureBuilderSession(task, profileId, this.deps.attempts.get(current.id), `role-invocation/${repairInvocation}/session`);
      const builderRepair = this.ensureHandoff({ id: handoffBuilderRepair, source: 'pm', target: 'builder', task, scope: currentScope, evidenceIds: [reviewReportId, directiveId], escalate: false, round: String(round) });
      const repairView = await this.deliver(builderRepair, 'builder', pmRepairView.invocation.invocation_id);
      if (repairView.operation?.status === 'UNKNOWN') return 'UNKNOWN';
      if (repairView.operation?.status !== 'SUCCEEDED') this.raiseProviderLimit(current.id);
      ensure(repairView.operation?.status === 'SUCCEEDED', 'AUTONOMY_REPAIR_INCOMPLETE', 'Repair operation did not complete');
      await this.closeSessionByKey(`role-invocation/${repairInvocation}/session`, current.id);
      this.collect(current.id);
      const next = this.ensureResultSet({ invocationId: repairInvocation, projectId: task.projectId, attemptId: current.id, operationId: repairView.operation.id, parent: previous.id }, task);
      const review = this.ensureHandoff({ id: handoffReview, source: 'builder', target: 'reviewer', task, scope: currentScope, evidenceIds: this.reviewContextIds(next.id), escalate: false, round: String(round + 1) });
      const reviewView = await this.deliver(review, 'reviewer', repairInvocation);
      if (reviewView.operation?.status === 'UNKNOWN') return 'UNKNOWN';
      reviewInvocation = this.deps.delivery.invocationId(handoffReview);
      reviewReportId = this.deps.results.review({ invocation_id: reviewInvocation, project_id: task.projectId, result_set_id: next.id, provider_response_evidence_id: this.reviewEvidence(reviewView) }, `auto/review/${current.id}/${round + 1}`).id;
      this.currentStep = `${task.spec.key}:gate-${round + 1}`;
      gate = this.deps.gate.submit(current.id, 'Autonomous repaired result', `auto/gate/${current.id}/${round + 1}`, this.config.reviewTrustMode);
      previous = next;
    }
    return this.finishAccepted(task, current, gate.acceptanceId);
  }
  /** Deterministic observation of the current rejected state. It is derived from
   * durable Evidence and the actual source bytes, never from model self-report. */
  /** Latest durable check result per checkId for a previous Attempt. */
  private latestChecks(attemptId: string): { checkId: string; passed: boolean; detail: string }[] {
    const latest = new Map<string, { checkId: string; passed: boolean; detail: string }>();
    this.deps.kernel.store.atomic(tx => tx.list('evidence_records')
      .filter(record => record.attemptId === attemptId && record.evidenceType === 'TEST_REPORT')
      .forEach(record => {
        const inspected = this.deps.evidence.inspect(record);
        const parsed = z.object({ checkId: Key, passed: z.boolean(), detail: z.string().optional() }).safeParse(inspected.content);
        if (inspected.valid && parsed.success) latest.set(parsed.data.checkId, { checkId: parsed.data.checkId, passed: parsed.data.passed, detail: parsed.data.detail ?? '' });
      }));
    return [...latest.values()];
  }
  private progressObservation(task: Task, attempt: TaskAttempt, round: number, gateReasons: readonly string[]): ProgressObservation {
    const latest = new Map<string, { checkId: string; passed: boolean; detail: string }>();
    this.deps.kernel.store.atomic(tx => tx.list('evidence_records')
      .filter(record => record.attemptId === attempt.id && record.evidenceType === 'TEST_REPORT')
      .forEach(record => {
        const inspected = this.deps.evidence.inspect(record);
        const parsed = z.object({ checkId: Key, passed: z.boolean(), detail: z.string().optional() }).safeParse(inspected.content);
        if (inspected.valid && parsed.success) latest.set(parsed.data.checkId, { checkId: parsed.data.checkId, passed: parsed.data.passed, detail: parsed.data.detail ?? '' });
      }));
    const reports = [...latest.values()], failing = reports.filter(report => !report.passed).map(report => report.checkId);
    const passing = reports.filter(report => report.passed).map(report => report.checkId).filter(check => !failing.includes(check));
    const toolReasons = gateReasons.filter(reason => /TOOL|PERMISSION|WRITE_|PATH_|WORKSPACE/i.test(reason));
    return {
      taskKey: task.spec.key, attemptId: attempt.id, round, gateReasons: [...gateReasons],
      failingChecks: failing, passingChecks: passing,
      failureDetails: reports.filter(report => !report.passed && report.detail).map(report => `${report.checkId}: ${report.detail.slice(0, 600)}`),
      sourceDigest: this.sourceDigest(task, attempt), scopeFiles: [...task.spec.expectedOutputs],
      toolFailureSignature: toolReasons.length ? toolReasons.sort().join(' | ') : null,
    };
  }
  private artifactsForOperation(operationId: string) {
    return this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.operationId === operationId && record.evidenceType === 'FILE_ARTIFACT'));
  }
  /** ACP terminal stop reason as observed on the dispatch result; business
   * completion is never inferred from it. */
  private stopReasonOf(view: ReturnType<RoleInvocationService['get']>): string | null {
    const summary = view.dispatch?.result?.summary ?? '';
    return /ACP stop reason: ([a-z_]+)/.exec(summary)?.[1] ?? null;
  }
  /** The Task is already deliverable even though the turn hit a model limit. */
  private checksPassNow(task: Task): boolean {
    let root: string;
    try { root = this.deps.agents.workspaces.authorize(task.projectId, this.aliasFor(task)); } catch { return false; }
    if (!task.spec.expectedOutputs.every(path => existsSync(join(root, path)))) return false;
    const files: FixedCheckFile[] = task.spec.expectedOutputs.map(snapshotPath => ({ root, snapshotPath }));
    return task.spec.requiredChecks.every(checkId => {
      const result = executeFixedCheck(checkId, files);
      return result.supported && result.passed;
    });
  }
  /** Every continuation must stay inside the same trusted Attempt/Session/Plan. */
  private assertContinuationSafe(task: Task, attempt: TaskAttempt, view: ReturnType<RoleInvocationService['get']>): void {
    ensure(view.operation?.status === 'SUCCEEDED', 'CONTINUATION_OPERATION', 'Continuation requires a terminal successful Builder operation');
    ensure(view.dispatch?.transportStatus === 'SETTLED', 'CONTINUATION_TRANSPORT', 'Continuation requires a settled Agent dispatch');
    ensure(view.session?.status === 'OPEN', 'CONTINUATION_SESSION', 'Continuation requires an open trusted Session');
    ensure(view.session.workspaceAlias === this.aliasFor(task), 'CONTINUATION_WORKSPACE', 'Session belongs to another workspace');
    const current = this.deps.attempts.get(attempt.id);
    ensure(current.executionGeneration === attempt.executionGeneration, 'CONTINUATION_GENERATION', 'Execution generation changed');
    this.deps.kernel.store.atomic(tx => {
      this.deps.kernel.assertActive(tx, tx.get('task_attempts', attempt.id));
      const version = tx.repositories.versions.get(task.planVersionId), plan = tx.repositories.plans.get(version.planId);
      ensure(version.status === 'APPROVED' && plan.activeVersionId === version.id, 'CONTINUATION_PLAN', 'Plan is no longer current and approved');
      ensure(!tx.list('external_operations').some(operation => operation.attemptId === attempt.id && !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(operation.status)), 'CONTINUATION_UNSETTLED', 'Continuation blocked by an unresolved external operation');
      return true;
    });
    ensure(this.securityAllows(), 'CONTINUATION_PAUSED', 'Project is paused or the security context changed');
  }
  private recordContinuationDirective(task: Task, attempt: TaskAttempt, round: number, stopReason: string, invocationId: string): string {
    const root = this.deps.agents.workspaces.authorize(task.projectId, this.aliasFor(task));
    // An expected output that already exists in the approved baseline is not a
    // completed artifact. Only a hash different from the approved input manifest
    // proves the Builder changed it.
    const baselineHashes = new Set((task.spec.executionContract?.inputManifest ?? []).map(item => item.contentHash));
    const artifacts = task.spec.expectedOutputs.map(path => {
      const absolute = join(root, path);
      if (!existsSync(absolute)) return { path, hash: null as string | null, state: 'MISSING' as const };
      const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
      return { path, hash, state: baselineHashes.has(hash) ? 'UNCHANGED_BASELINE' as const : 'CHANGED' as const };
    });
    const completed = artifacts.filter(item => item.state === 'CHANGED').map(item => ({ path: item.path, hash: item.hash }));
    const missing = artifacts.filter(item => item.state === 'MISSING').map(item => item.path);
    const unchangedBaseline = artifacts.filter(item => item.state === 'UNCHANGED_BASELINE').map(item => item.path);
    const failedChecks = task.spec.requiredChecks.map(checkId => {
      const result = executeFixedCheck(checkId, task.spec.expectedOutputs.map(snapshotPath => ({ root, snapshotPath })));
      return { checkId, passed: result.passed, detail: result.detail.slice(0, 1200) };
    });
    // A large baseline file is the common max_tokens trap: give the model
    // bounded anchors (function signature plus a short window) so it can patch a
    // local region instead of reading or rewriting the whole file.
    const largeFileHints = unchangedBaseline.flatMap(path => {
      try {
        const absolute = join(root, path), bytes = statSync(absolute).size;
        if (bytes < 12000) return [];
        const lines = readFileSync(absolute, 'utf8').split(/\r?\n/);
        const anchors = lines.map((line, index) => ({ line, index }))
          .filter(entry => /^[ \t]*def (?:metrics_snapshot|metrics_summary)\b/.test(entry.line)).slice(0, 2)
          .map(entry => ({ line: entry.index + 1, signature: entry.line.trim(), excerpt: lines.slice(entry.index, entry.index + 18).join('\n').slice(0, 1200) }));
        return [{ path, bytes, totalLines: lines.length, anchors }];
      } catch { return []; }
    });
    const directive = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'task-continuation').record({
      attemptId: attempt.id, operationId: null, evidenceType: 'CONTINUATION_DIRECTIVE',
      content: {
        taskId: task.id, taskKey: task.spec.key, attemptId: attempt.id, executionGeneration: attempt.executionGeneration,
        round, stopReason, priorInvocationId: invocationId,
        originalGoal: task.spec.title, requirementIds: [...task.spec.requirementIds], expectedOutputs: [...task.spec.expectedOutputs],
        requiredChecks: [...task.spec.requiredChecks], completedArtifacts: completed, missingOutputs: missing,
        unchangedBaselineOutputs: unchangedBaseline, failedChecks, largeFileHints,
        instructions: [
          'Continue the same approved Task in this same Session from the current workspace state.',
          'An expected output that already exists in the baseline is NOT complete; modify it until requiredChecks pass.',
          'If a required check fails, use its detail to make the smallest change. For a large file, use largeFileHints.anchors to choose a bounded read(offset, limit) window, then modify the target function with apply_patch; give every hunk enough context lines to match exactly one location. Never read or rewrite the whole file.',
          'Do not redo writes or side effects that already completed; read the current files before editing further.',
          'Finish every missing or unchanged expected output and make all required checks pass.',
          'Do not expand files, tools, workspace scope, permissions or acceptance criteria.',
          'Do not restate project history or produce a new plan; continue the implementation directly.',
        ],
      },
    }, `auto/continuation-directive/${attempt.id}/${round}`);
    return this.deps.evidence.verify(directive.id).evidence.id;
  }
  private recordContinuationStall(task: Task, attempt: TaskAttempt, round: number, stopReason: string): void {
    const trigger = this.deps.core.events(task.id).at(-1);
    const requestId = this.humanActions.requestId(task.projectId, task.id, trigger?.id ?? task.id, 'CONTINUATION_STALLED', round);
    const root = (() => { try { return this.deps.agents.workspaces.authorize(task.projectId, this.aliasFor(task)); } catch { return null; } })();
    if (!this.humanActions.get(requestId)) {
      this.humanActions.request({
        requestId, projectId: task.projectId, planVersionId: task.planVersionId, taskId: task.id, attemptId: attempt.id, triggerEventId: trigger?.id ?? task.id,
        problem: `Continuation stalled on ${task.spec.key}: max_tokens repeated without new artifacts or checks`,
        facts: { round, stopReason, expectedOutputs: task.spec.expectedOutputs, missingOutputs: root ? task.spec.expectedOutputs.filter(path => !existsSync(join(root, path))) : [] },
        attemptedActions: [`Automatic continuations executed: ${round}`, 'No new file artifact or passing check was observed between continuations'],
        blockedReason: 'AUTONOMY_CONTINUATION_STALLED', requiredDecision: 'DIAGNOSE_OR_REPLAN',
        options: [
          { option: 'AUTHORIZE_CONTINUATION', description: 'Authorize another continuation with an explicit next step' },
          { option: 'REQUEST_REPLAN', description: 'Request a Planner diagnosis before further work' },
          { option: 'REJECTED', description: 'Keep the Task blocked for human investigation' },
        ],
        budgetImpact: 'Further work uses the existing role budget accounts; no limit was changed automatically', evidenceReferences: [],
      }, `auto/human-action/${requestId}`);
    }
    const record = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'task-continuation').record({
      attemptId: attempt.id, operationId: null, evidenceType: 'AUTONOMY_CONTINUATION_STALLED',
      content: { taskId: task.id, taskKey: task.spec.key, round, stopReason, humanActionRequestId: requestId },
    }, `auto/continuation-stalled/${attempt.id}/${round}`);
    this.deps.evidence.verify(record.id);
    this.continuationStalls++;
    this.block(task, `CONTINUATION_STALLED:${stopReason}`.slice(0, 400));
  }
  private sourceDigest(task: Task, attempt: TaskAttempt): string {
    // The observed source is the collected artifact set plus any literal path from
    // the approved Task scope that currently exists. Phrases like "processed files"
    // are not paths and must not fabricate a constant digest.
    const artifactHashes = this.deps.kernel.store.atomic(tx => [...new Set(tx.list('evidence_records')
      .filter(record => record.attemptId === attempt.id && record.evidenceType === 'FILE_ARTIFACT')
      .map(record => record.contentHash))].sort());
    const binding = this.worktrees?.bindingFor(attempt.id) ?? null;
    let root: string | null = null;
    try { root = binding?.worktreePath ?? this.deps.agents.workspaces.authorize(task.projectId, this.aliasFor(task)); }
    catch { root = null; }
    const fileHashes = root ? [...task.spec.expectedOutputs].sort().flatMap(path => {
      if (/^[A-Za-z]:|^[\\/]|(^|[\\/])\.\.([\\/]|$)/.test(path) || /[\s]/.test(path)) return [];
      try { return [`${path}:${createHash('sha256').update(readFileSync(join(root!, path))).digest('hex')}`]; }
      catch { return []; }
    }) : [];
    return this.deps.kernel.runtime.hash({ artifacts: artifactHashes, files: fileHashes });
  }
  /** Failure evidence the Builder needs for a targeted repair. Protected files,
   * checks and acceptance criteria are listed as immutable. */
  private recordRepairDirective(task: Task, attempt: TaskAttempt, round: number, gateReasons: readonly string[], reviewReportId: string, observation: ProgressObservation, evaluation: ReturnType<typeof evaluateProgress>): string {
    const directive = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'failure-evidence-repair').record({
      attemptId: attempt.id, operationId: null, evidenceType: 'REPAIR_DIRECTIVE',
      content: {
        taskId: task.id, taskKey: task.spec.key, attemptId: attempt.id, executionGeneration: attempt.executionGeneration, round,
        failedAcceptance: [...gateReasons], failingChecks: observation.failingChecks, passingChecks: observation.passingChecks,
        failureDetails: observation.failureDetails, allowedWriteScope: observation.scopeFiles, immutableChecks: [...task.spec.requiredChecks],
        reviewReportId, previousRepairs: round - 1, progress: { verdict: evaluation.verdict, repeated: evaluation.repeated, reasons: evaluation.reasons },
        instructions: [
          'Fix only the failing acceptance conditions listed in failedAcceptance and failingChecks.',
          'Keep every passing check passing; do not rewrite unrelated working code.',
          'Read the current implementation before editing and reuse it instead of starting over.',
          'Never modify protected tests, package metadata, acceptance criteria, or files outside allowedWriteScope.',
        ],
      },
    }, `auto/repair-directive/${attempt.id}/${round}`);
    return this.deps.evidence.verify(directive.id).evidence.id;
  }
  /** No progress is escalated as a Human Action Request; the driver never widens
   * scope, changes acceptance criteria or loops the same prompt. */
  private escalateNoProgress(task: Task, attempt: TaskAttempt, round: number, gateReasons: readonly string[], observation: ProgressObservation, evaluation: ReturnType<typeof evaluateProgress>, progressEvidenceId: string): void {
    const trigger = this.deps.core.events(task.id).at(-1);
    const requestId = this.humanActions.requestId(task.projectId, task.id, trigger?.id ?? task.id, 'NO_PROGRESS', round);
    if (!this.humanActions.get(requestId)) {
      this.humanActions.request({
        requestId, projectId: task.projectId, planVersionId: task.planVersionId, taskId: task.id, attemptId: attempt.id, triggerEventId: trigger?.id ?? task.id,
        problem: `No progress on ${task.spec.key}: the same failure recurred over an unchanged source tree`,
        facts: { round, signature: evaluation.signature, repeated: evaluation.repeated, failingChecks: observation.failingChecks, gateReasons: [...gateReasons], reasons: evaluation.reasons },
        attemptedActions: [`Bounded repair rounds executed: ${round}`, 'Identical failure signature observed with no source change'],
        blockedReason: `AUTONOMY_NO_PROGRESS: ${evaluation.reasons.join('; ')}`,
        requiredDecision: 'DIAGNOSE_OR_REPLAN',
        options: [
          { option: 'AUTHORIZE_REPAIR', description: 'Authorize one more bounded repair with a different approach inside the same Task worktree' },
          { option: 'REQUEST_REPLAN', description: 'Request a bounded Planner diagnosis or plan change' },
          { option: 'REJECTED', description: 'Keep the Task blocked for human investigation' },
        ],
        budgetImpact: 'Further work uses the existing role budget accounts; no limit was changed automatically',
        evidenceReferences: [progressEvidenceId],
      }, `auto/human-action/${requestId}`);
    }
    const record = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'autonomy-progress-evaluator').record({
      attemptId: attempt.id, operationId: null, evidenceType: 'AUTONOMY_NO_PROGRESS',
      content: { taskId: task.id, taskKey: task.spec.key, round, evaluation, observation, humanActionRequestId: requestId, triggerEventId: trigger?.id ?? task.id },
    }, `auto/no-progress/${attempt.id}/${round}`);
    this.deps.evidence.verify(record.id);
    this.block(task, `NO_PROGRESS:${evaluation.reasons.join('; ')}`.slice(0, 400));
  }

  private finishAccepted(task: Task, attempt: TaskAttempt, acceptanceId: string | null): 'COMPLETED' {
    ensure(acceptanceId, 'WORKTREE_ACCEPTANCE', 'Accepted gate did not record an acceptance');
    this.tickAll();
    if (!this.worktrees) { this.closeAttemptSession(attempt.id); return 'COMPLETED'; }
    try {
      const result = this.worktrees.commitResult(task, attempt, acceptanceId);
      this.worktreeResults.set(attempt.id, { commit: result.commit });
    } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message.slice(0, 300) : 'Worktree result failed'), { code: 'WORKTREE_RESULT_FAILED' });
    }
    this.tickAll();
    this.closeAttemptSession(attempt.id);
    return 'COMPLETED';
  }
  private contextDiagnostics(): string {
    try {
      const pkg = this.deps.kernel.store.atomic(tx => tx.list('context_package_records').at(-1));
      if (!pkg) return 'no-package';
      const scope: RoleScope = { project_id: pkg.project_id, plan_version_id: pkg.plan_version_id, task_id: pkg.task_id, attempt_id: pkg.attempt_id, execution_generation: pkg.execution_generation, workspace_alias: pkg.workspace_alias };
      const stale = pkg.included_context.filter(item => { try { const current = this.deps.sources.resolve(item.context_id, scope); return !current.valid || current.reference.content_hash !== item.content_hash; } catch { return true; } }).map(item => item.source_type);
      return JSON.stringify({ role: pkg.role_id, stale, omitted: pkg.omitted_context.map(item => item.reason).slice(0, 6) }).slice(0, 200);
    } catch { return 'diag-unavailable'; }
  }
  /** The current collected snapshot of an Attempt whose pinned checks already
   * passed and that has not been reviewed yet. */
  private pendingReview(task: Task, attempt: TaskAttempt): { resultSet: ReturnType<TaskContinuationDriver['ensureResultSet']>; invocationId: string } | null {
    const sets = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.attemptId === attempt.id && record.evidenceType === 'ROLE_RESULT_SET' && record.verificationStatus === 'VERIFIED'));
    const latest = sets.at(-1);
    if (!latest) return null;
    const parsed = ResultSetSchema.safeParse(this.deps.evidence.inspect(latest).content);
    if (!parsed.success) return null;
    const reviewed = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.attemptId === attempt.id && record.evidenceType === 'REVIEW_REPORT'));
    if (reviewed.some(record => z.object({ result_set_id: Id }).passthrough().safeParse(this.deps.evidence.inspect(record).content).data?.result_set_id === latest.id)) return null;
    const reports = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.attemptId === attempt.id && record.evidenceType === 'TEST_REPORT'));
    const passed = new Set(reports.flatMap(record => {
      const parsedReport = z.object({ checkId: Text, passed: z.boolean() }).passthrough().safeParse(this.deps.evidence.inspect(record).content);
      return parsedReport.success && parsedReport.data.passed ? [parsedReport.data.checkId] : [];
    }));
    if (!task.spec.requiredChecks.every(check => passed.has(check))) return null;
    return { resultSet: latest, invocationId: parsed.data.invocation_id };
  }
  /** The newest egress refusal for this Attempt, so a provider limit becomes a
   * deferral (or an explicit quota stop) instead of a generic failure. */
  private providerLimit(attemptId: string): { kind: 'TRANSIENT' | 'QUOTA'; retryAfterMs: number | null; reason: string } | null {
    const records = this.deps.kernel.store.atomic(tx => tx.list('evidence_records')
      .filter(record => record.attemptId === attemptId && record.evidenceType === 'PROVIDER_EGRESS_RESULT')
      .slice(-40).reverse());
    for (const record of records) {
      const parsed = z.object({ rate_limit_kind: z.enum(['NONE', 'TRANSIENT', 'QUOTA']).optional(), retry_after_ms: z.number().nullable().optional() })
        .passthrough().safeParse(this.deps.evidence.inspect(record).content);
      if (!parsed.success || !parsed.data.rate_limit_kind || parsed.data.rate_limit_kind === 'NONE') continue;
      return { kind: parsed.data.rate_limit_kind, retryAfterMs: parsed.data.retry_after_ms ?? null, reason: `Provider ${parsed.data.rate_limit_kind.toLowerCase()} limit` };
    }
    return null;
  }
  private raiseProviderLimit(attemptId: string): void {
    const limit = this.providerLimit(attemptId);
    if (!limit) return;
    const error = new Error(`${limit.reason}${limit.retryAfterMs !== null ? ` (retry after ${limit.retryAfterMs}ms)` : ''}`) as Error & { code: string; retryAfterMs: number | null };
    error.code = limit.kind === 'QUOTA' ? 'PROVIDER_QUOTA_EXHAUSTED' : 'PROVIDER_RATE_LIMITED';
    error.retryAfterMs = limit.retryAfterMs;
    throw error;
  }
  private defer(task: Task, attemptId: string, untilMs: number, reason: string): void {
    const notBefore = new Date(untilMs).toISOString();
    const record = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'provider-deferral').record({
      attemptId, operationId: null, evidenceType: 'AUTONOMY_PROVIDER_DEFERRED',
      content: { taskId: task.id, taskKey: task.spec.key, not_before: notBefore, reason: reason.slice(0, 300) },
    }, `auto/provider-deferred/${task.id}/${notBefore}`);
    this.deps.evidence.verify(record.id);
    this.deferredUntil.set(task.id, untilMs);
    this.lastError = `PROVIDER_DEFERRED:${task.spec.key}:until=${notBefore}`;
  }
  private loadDeferrals(): void {
    const now = Date.now();
    for (const record of this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(item => item.evidenceType === 'AUTONOMY_PROVIDER_DEFERRED'))) {
      const parsed = z.object({ taskId: Id, not_before: z.string() }).safeParse(this.deps.evidence.inspect(record).content);
      if (!parsed.success) continue;
      const until = Date.parse(parsed.data.not_before);
      if (Number.isFinite(until) && until > now) this.deferredUntil.set(parsed.data.taskId, until);
    }
  }
  private block(task: Task, reason: string): void {
    if (this.deps.hostLease && !this.deps.hostLease.isHeld()) { this.lastError = 'HOST_LEASE_LOST'; return; }
    this.deps.kernel.store.atomic(tx => {
      const current = tx.repositories.tasks.get(task.id);
      if (['COMPLETED', 'CANCELLED', 'BLOCKED', 'PAUSED'].includes(current.status)) return;
      const head = tx.list('execution_heads').find(h => h.taskId === task.id);
      if (head) { const attempt = tx.get('task_attempts', head.attemptId); if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(attempt.status)) this.deps.attempts.moveIn(tx, attempt, 'FAILED', 'Autonomous continuation stopped'); }
      // The command key includes the observed Task revision: the same Task may be
      // blocked again after a trusted human authorization, and that is a different fact.
      const key = `auto/block/${task.id}/${current.rowVersion}/${this.deps.kernel.runtime.hash(reason).slice(0, 8)}`;
      new Core(tx.application, this.deps.kernel.runtime).transition(current.id, current.rowVersion, 'BLOCKED', reason, { quiescent: true }, key);
    });
    const head = this.deps.kernel.store.atomic(tx => tx.list('execution_heads').find(h => h.taskId === task.id)?.attemptId ?? null);
    if (head) this.closeAttemptSession(head);
  }
}

/** Wake-driven host worker. It only schedules the driver; all durable decisions
 * are re-derived from Core/Events on every pass. */
export class TaskContinuationWorker {
  private active = false;
  private pending: ReturnType<typeof setImmediate> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  constructor(readonly driver: TaskContinuationDriver, private readonly signal: WakeSignal, readonly scanMs = 250) { }
  start(): void {
    ensure(!this.active, 'WORKER_RUNNING', 'Continuation worker already started');
    this.active = true; this.unsubscribe = this.signal.subscribe(() => this.wake());
    this.timer = setInterval(() => this.wake(), this.scanMs); this.driver.start(); this.wake();
  }
  private wake(): void {
    if (!this.active || this.pending) return;
    this.pending = setImmediate(() => { this.pending = undefined; if (!this.active) return; void this.driver.pump().catch(error => { this.driver.stop(); void error; }); });
  }
  stop(): void {
    this.active = false; this.unsubscribe?.(); this.unsubscribe = undefined;
    if (this.pending) clearImmediate(this.pending); if (this.timer) clearInterval(this.timer);
    this.pending = undefined; this.timer = undefined; this.driver.stop();
  }
}
