import { z } from 'zod';
import { Core } from '../core.js';
import { Hash, Id, Key, Text, Utc, type PlanSnapshot, type PlanVersion, type Task } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import { validateSnapshot } from '../../domain/task/dag.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { AttemptService } from '../execution/attempts.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import type { GitWorktreeService } from '../workspace/worktrees.js';
import type { GitIntegrationCoordinator } from '../delivery/git-integration.js';
import type { ExecutionEvidence } from '../../domain/execution/models.js';

/** A Planner proposal is an untrusted suggestion. It can create a DRAFT
 * PlanVersion, never an approved or active one. Approval and activation remain
 * the existing trusted commands. */
export const ReplanProposalSchema = z.strictObject({
  proposalId: Id, projectId: Id, planId: Id, basePlanVersionId: Id, draftVersionId: Id, contentHash: Hash,
  problem: Text, changes: z.array(z.strictObject({ kind: Key, description: Text })),
  preservedOutcomes: z.array(z.strictObject({ taskKey: Key, acceptanceId: Id, snapshotDigest: Text })),
  reexecuteTaskKeys: z.array(Key), invalidatedAcceptanceIds: z.array(Id),
  newDependencies: z.array(z.strictObject({ predecessor: Key, successor: Key })),
  risks: z.array(Text), requiredApprovals: z.array(Text),
  workspacePlan: z.strictObject({ reuseTaskKeys: z.array(Key), quarantineTaskKeys: z.array(Key) }),
  anchorAttemptId: Id, plannerEvidenceId: Id, status: z.literal('PROPOSED'), createdAt: Utc,
});
export type ReplanProposal = z.infer<typeof ReplanProposalSchema>;

const DrainReportSchema = z.strictObject({
  fromVersionId: Id, toVersionId: Id.nullable(), released: z.array(Key), quarantined: z.array(z.strictObject({ taskKey: Key, reason: Text })),
  settledAttemptIds: z.array(Id), recordedAt: Utc,
});
export type DrainReport = z.infer<typeof DrainReportSchema>;

export interface ReplanDeps {
  readonly core: Core;
  readonly kernel: ExecutionKernel; readonly evidence: EvidenceService; readonly attempts: AttemptService;
  readonly security: RuntimeSecurity;
  readonly worktrees: GitWorktreeService | null; readonly integration: GitIntegrationCoordinator | null;
  readonly config: { readonly projectId: string; readonly planId: string };
  readonly settle: () => Promise<number>;
  readonly validateRoleCoverage?: (version: PlanVersion, tasks: readonly Task[]) => void;
}

/** Deterministic Safe Drain. It never deletes a Worktree whose writers, external
 * operations or fence are unresolved; those stay quarantined and their new-plan
 * consumers stay blocked. */
export function planDrainRequested(kernel: ExecutionKernel, evidence: EvidenceService, versionId: string): boolean {
  return kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'PLAN_DRAIN_INTENT').some(record => {
    const inspected = evidence.inspect(record);
    return inspected.valid && (inspected.content as { fromVersionId?: string }).fromVersionId === versionId;
  }));
}

export class ReplanProposalService {
  constructor(private readonly deps: ReplanDeps) { }
  private core() { return this.deps.core; }
  propose(input: { anchorTaskId: string; problem: string; snapshot: unknown; changes: readonly { kind: string; description: string }[]; risks?: readonly string[]; requiredApprovals?: readonly string[]; preserveTaskKeys?: readonly string[] }, key: string): { proposal: ReplanProposal; draft: PlanVersion } {
    const plan = this.core().getPlan(this.deps.config.planId);
    ensure(plan.projectId === this.deps.config.projectId && plan.activeVersionId, 'REPLAN_SCOPE', 'Approved active plan required');
    const base = this.core().getVersion(plan.activeVersionId);
    ensure(base.status === 'APPROVED' && base.approval?.contentHash === base.contentHash, 'REPLAN_SCOPE', 'Base plan version must be approved');
    const snapshot: PlanSnapshot = validateSnapshot(input.snapshot);
    ensure(this.deps.kernel.runtime.hash(snapshot) !== base.contentHash, 'REPLAN_NO_CHANGE', 'Proposal does not change the approved plan');
    const baseTasks = this.core().tasks(base.id), anchorTask = this.core().getTask(input.anchorTaskId);
    ensure(anchorTask.planVersionId === base.id, 'REPLAN_SCOPE', 'Proposal must be anchored to the current plan');
    const head = this.deps.kernel.store.atomic(tx => tx.list('execution_heads').find(row => row.taskId === anchorTask.id));
    ensure(head, 'REPLAN_ANCHOR', 'A durable Attempt is required to anchor proposal Evidence');
    const accepted = baseTasks.filter(task => task.status === 'COMPLETED' && task.acceptanceId);
    const preserved = (input.preserveTaskKeys ?? []).map(taskKey => {
      const found = accepted.find(task => task.spec.key === taskKey);
      ensure(found, 'REPLAN_PRESERVE', `Task ${taskKey} has no accepted outcome to preserve`);
      const acceptance = this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(found!.acceptanceId!));
      return { taskKey, acceptanceId: found!.acceptanceId!, snapshotDigest: acceptance.snapshotDigest };
    });
    const reexecute = snapshot.tasks.map(task => task.key).filter(taskKey => accepted.some(task => task.spec.key === taskKey));
    const invalidated = accepted.filter(task => snapshot.tasks.some(spec => spec.key === task.spec.key)).map(task => task.acceptanceId!);
    const plannerEvidence = this.deps.evidence.recorder('AGENT_SELF_REPORT', 'planner-replan-proposal').record({
      attemptId: head.attemptId, operationId: null, evidenceType: 'REPLAN_PROPOSAL_SOURCE',
      content: { snapshot, problem: input.problem, changes: [...input.changes], risks: [...(input.risks ?? [])], generatedBy: 'CONTROLLED_FAKE_PLANNER_OUTPUT' },
    }, `${key}/planner`);
    const draft = this.core().createVersion(plan.id, base.id, snapshot, `${key}/version`);
    const proposalId = this.deps.kernel.runtime.id();
    const proposal = ReplanProposalSchema.parse({
      proposalId, projectId: plan.projectId, planId: plan.id, basePlanVersionId: base.id, draftVersionId: draft.id, contentHash: draft.contentHash,
      problem: input.problem, changes: input.changes.map(change => ({ kind: Key.parse(change.kind), description: Text.parse(change.description) })),
      preservedOutcomes: preserved, reexecuteTaskKeys: reexecute, invalidatedAcceptanceIds: invalidated,
      newDependencies: snapshot.dependencies.map(edge => ({ predecessor: edge.predecessor, successor: edge.successor })),
      risks: (input.risks ?? []).map(risk => Text.parse(risk)), requiredApprovals: (input.requiredApprovals ?? ['HUMAN_PLAN_APPROVAL']).map(approval => Text.parse(approval)),
      workspacePlan: {
        reuseTaskKeys: snapshot.tasks.map(task => task.key).filter(taskKey => baseTasks.some(task => task.spec.key === taskKey)),
        quarantineTaskKeys: [...new Set([...preserved.map(item => item.taskKey), ...reexecute])].filter(taskKey => !snapshot.tasks.some(task => task.key === taskKey)),
      },
      anchorAttemptId: head.attemptId, plannerEvidenceId: plannerEvidence.id, status: 'PROPOSED', createdAt: this.deps.kernel.runtime.now(),
    });
    this.deps.kernel.command('replan-proposal', `auto/replan/${proposalId}`, { proposalId, draftVersionId: draft.id }, ReplanProposalSchema, () => proposal);
    return { proposal, draft };
  }
  proposal(proposalId: string): ReplanProposal {
    const row = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(`auto/replan/${proposalId}`));
    ensure(row, 'REPLAN_NOT_FOUND', 'Replan proposal does not exist');
    return ReplanProposalSchema.parse(row.result);
  }
  /** Records the explicit human approval of one exact proposal and draft hash.
   * The record is Evidence, so it cannot be fabricated by a Planner or Builder. */
  approvalEvidence(proposalId: string, actor: string, key: string): ExecutionEvidence {
    const proposal = this.proposal(proposalId), draft = this.core().getVersion(proposal.draftVersionId);
    ensure(draft.status === 'DRAFT' && draft.contentHash === proposal.contentHash && this.deps.kernel.runtime.hash(draft.snapshot) === draft.contentHash, 'REPLAN_STALE', 'Draft changed after the proposal');
    ensure(proposal.basePlanVersionId === this.core().getPlan(proposal.planId).activeVersionId, 'REPLAN_STALE', 'Active plan changed after the proposal');
    const evidence = this.deps.evidence.recorder('HUMAN_CONFIRMATION', actor).record({
      attemptId: proposal.anchorAttemptId, operationId: null, evidenceType: 'PLAN_APPROVAL',
      content: { proposalId, draftVersionId: draft.id, contentHash: draft.contentHash, decision: 'APPROVE', actor },
    }, key);
    return this.deps.evidence.verify(evidence.id).evidence;
  }
  /** Trusted activation: verify approval, request Safe Drain, settle the old plan,
   * release only provably safe Worktrees, then use the existing approval and
   * activation commands. */
  async activate(input: { proposalId: string; approvalEvidenceId: string; prepareRoles?: (version: PlanVersion, tasks: readonly Task[]) => void }, key: string): Promise<{ versionId: string; drain: DrainReport }> {
    const proposal = this.proposal(input.proposalId), draft = this.core().getVersion(proposal.draftVersionId);
    const approval = this.deps.kernel.store.atomic(tx => { const record = tx.get('evidence_records', Id.parse(input.approvalEvidenceId)); this.deps.evidence.assertOwnership(tx, record); return record; });
    const inspected = this.deps.evidence.inspect(approval);
    ensure(inspected.valid && approval.evidenceType === 'PLAN_APPROVAL' && approval.evidenceSource === 'HUMAN_CONFIRMATION', 'REPLAN_APPROVAL', 'Trusted human plan approval Evidence required');
    const proof = z.object({ proposalId: Id, draftVersionId: Id, contentHash: Hash, decision: z.literal('APPROVE') }).parse(inspected.content);
    ensure(proof.proposalId === proposal.proposalId && proof.draftVersionId === draft.id && proof.contentHash === proposal.contentHash, 'REPLAN_APPROVAL', 'Approval binds a different proposal or content hash');
    const plan = this.core().getPlan(proposal.planId);
    ensure(plan.activeVersionId === proposal.basePlanVersionId, 'REPLAN_STALE', 'Active plan changed before activation');
    ensure(draft.status === 'DRAFT', 'REPLAN_STALE', 'Draft is no longer fresh');
    const marker = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'plan-switch-coordinator').record({
      attemptId: proposal.anchorAttemptId, operationId: null, evidenceType: 'PLAN_DRAIN_INTENT',
      content: { fromVersionId: proposal.basePlanVersionId, toVersionId: draft.id, proposalId: proposal.proposalId, approvalEvidenceId: approval.id },
    }, `auto/drain/${draft.id}`);
    this.deps.evidence.verify(marker.id);
    await this.deps.settle();
    const drain = this.drain(proposal.basePlanVersionId, proposal.anchorAttemptId, `${key}/drain`);
    this.core().approveVersion(draft.id, draft.rowVersion, draft.contentHash, `human:${approval.id}`, `${key}/approve`);
    const tasks = this.core().tasks(draft.id);
    input.prepareRoles?.(draft, tasks);
    this.deps.validateRoleCoverage?.(draft, tasks);
    this.core().activateVersion(draft.id, proposal.basePlanVersionId, `${key}/activate`);
    this.core().refreshReadiness(draft.id, `${key}/ready`);
    return { versionId: draft.id, drain };
  }
  drain(fromVersionId: string, anchorAttemptId: string, key: string): DrainReport {
    const tasks = this.core().tasks(fromVersionId), heads = this.deps.kernel.store.atomic(tx => tx.list('execution_heads'));
    const released: string[] = [], quarantined: { taskKey: string; reason: string }[] = [], settled: string[] = [];
    for (const task of tasks) {
      const head = heads.find(row => row.taskId === task.id);
      if (!head) { if (!['COMPLETED', 'CANCELLED'].includes(task.status)) quarantined.push({ taskKey: task.spec.key, reason: `NO_ATTEMPT:${task.status}` }); continue; }
      const attempt = this.deps.attempts.get(head.attemptId);
      const operations = this.deps.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === head.attemptId));
      if (['DISPATCHING', 'RUNNING', 'PREPARING'].includes(attempt.status)) {
        const unresolved = operations.some(operation => ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'UNKNOWN', 'RECONCILING', 'MANUAL_REVIEW'].includes(operation.status));
        if (unresolved) {
          this.settleAttempt(task, attempt, key);
          settled.push(attempt.id);
          quarantined.push({ taskKey: task.spec.key, reason: 'UNKNOWN_OPERATION_QUARANTINED' });
        } else quarantined.push({ taskKey: task.spec.key, reason: 'EXECUTION_STILL_ACTIVE' });
        continue;
      }
      if (task.status !== 'COMPLETED' || !task.acceptanceId) { if (task.status !== 'CANCELLED') quarantined.push({ taskKey: task.spec.key, reason: `TASK_${task.status}:${attempt.status}` }); continue; }
      const cleanup = this.deps.worktrees ? this.deps.worktrees.cleanup(head.attemptId) : { removed: false, reason: 'NO_WORKTREE_SERVICE' };
      if (cleanup.removed) released.push(task.spec.key); else quarantined.push({ taskKey: task.spec.key, reason: cleanup.reason });
    }
    const report = DrainReportSchema.parse({ fromVersionId, toVersionId: null, released, quarantined, settledAttemptIds: settled, recordedAt: this.deps.kernel.runtime.now() });
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'plan-switch-coordinator').record({
      attemptId: anchorAttemptId, operationId: null, evidenceType: 'PLAN_DRAIN_RESULT', content: report,
    }, key);
    this.deps.evidence.verify(evidence.id);
    return report;
  }
  /** Conservative stop of an old-plan Attempt with unresolved external work. The
   * Task becomes quiescent and blocked; the Worktree, fence and operations stay. */
  private settleAttempt(task: Task, attempt: { id: string }, key: string): void {
    this.deps.kernel.store.atomic(tx => {
      const current = tx.get('task_attempts', attempt.id);
      if (['DISPATCHING', 'RUNNING', 'PREPARING'].includes(current.status)) this.deps.attempts.moveIn(tx, current, 'UNKNOWN', 'Safe Drain: old plan stopped with unresolved external work');
      const fresh = tx.repositories.tasks.get(task.id);
      if (!['COMPLETED', 'CANCELLED', 'BLOCKED'].includes(fresh.status))
        new Core(tx.application, this.deps.kernel.runtime).transition(fresh.id, fresh.rowVersion, 'BLOCKED', 'Safe Drain: old plan stopped with unresolved external work', { quiescent: true }, `${key}/block/${task.id}`);
    });
  }
}
