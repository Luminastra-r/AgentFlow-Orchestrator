import { ensure } from '../errors.js';
import { TaskSchema, type Task, type TaskStatus, type TransitionProof } from '../models.js';

// This table is the sole authority for task status changes. Same-state requests
// are rejected here; command receipts handle exact request replay upstream.
export const transitions: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  PENDING: ['READY', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  READY: ['DISPATCHING', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  DISPATCHING: ['RUNNING', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  RUNNING: ['REVIEW', 'FAILED', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  REVIEW: ['COMPLETED', 'FAILED', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  BLOCKED: ['PENDING', 'READY', 'PAUSED', 'CANCELLED'],
  PAUSED: ['PENDING', 'READY', 'BLOCKED', 'CANCELLED'],
  FAILED: ['PENDING', 'READY', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  COMPLETED: [], CANCELLED: [],
};
export interface GuardContext {
  readonly active: boolean; readonly dependenciesSatisfied: boolean; readonly epoch: number; readonly now: string;
}
export function transitionTask(task: Task, to: TaskStatus, reason: string, proof: TransitionProof, ctx: GuardContext): Task {
  ensure(transitions[task.status].includes(to), 'INVALID_TRANSITION', `${task.status} -> ${to} is forbidden`);
  const quiescent = proof.quiescent === true || task.quiescent;
  if (!['BLOCKED', 'PAUSED', 'CANCELLED'].includes(to)) ensure(ctx.active, 'INACTIVE_PLAN', 'Task plan must be active and approved');
  if (['PENDING', 'READY'].includes(to)) {
    ensure(quiescent, 'NOT_QUIESCENT', 'Old execution must be stopped or isolated');
    if (['BLOCKED', 'PAUSED'].includes(task.status)) ensure(proof.blockResolved, 'UNRESOLVED_BLOCK', 'Recovery must be explicitly confirmed');
    if (task.status === 'FAILED') ensure(proof.retryAuthorized, 'RETRY_REQUIRED', 'Explicit retry authorization required');
  }
  if (to === 'READY' || to === 'DISPATCHING') ensure(ctx.dependenciesSatisfied, 'DEPENDENCIES_UNSATISFIED', 'Predecessors are not complete');
  if (to === 'DISPATCHING') {
    ensure(proof.execution, 'DISPATCH_PROOF_REQUIRED', 'Execution, budget reservation and resource lock required');
    ensure(proof.execution.epoch === ctx.epoch && proof.execution.leaseExpiresAt > ctx.now, 'STALE_EXECUTION', 'Execution epoch or lease is invalid');
    ensure(proof.execution.attemptId !== task.execution?.attemptId, 'REUSED_ATTEMPT', 'A retry requires a new attempt identity');
  }
  if (['RUNNING', 'REVIEW', 'COMPLETED'].includes(to)) {
    ensure(task.execution && task.execution.epoch === ctx.epoch && task.execution.leaseExpiresAt > ctx.now, 'STALE_EXECUTION', 'Valid execution identity required');
  }
  if (to === 'RUNNING') ensure(proof.acceptedAttemptId === task.execution?.attemptId, 'ACK_REQUIRED', 'Matching acceptance receipt required');
  if (to === 'REVIEW') ensure(proof.completionClaim || proof.submission, 'RESULT_REQUIRED', 'Completion claim or result reference required');
  if (to === 'FAILED' || to === 'CANCELLED') ensure(quiescent, 'NOT_QUIESCENT', 'Cannot release an uncontrolled execution');
  if (to === 'COMPLETED') {
    const a = proof.acceptance;
    const s = task.submission;
    ensure(a && s, 'ACCEPTANCE_REQUIRED', 'Submitted artifact and task acceptance are required');
    ensure(a.taskId === task.id && a.specHash === task.specHash && a.snapshotDigest === s.snapshotDigest, 'WRONG_ACCEPTANCE', 'Acceptance must bind the exact task and snapshot');
    ensure(a.artifactEvidenceIds.length === s.artifactEvidenceIds.length && a.artifactEvidenceIds.every(id => s.artifactEvidenceIds.includes(id)), 'WRONG_ACCEPTANCE', 'Artifact evidence must match submission');
    ensure(new Set(a.checks.map(c => c.checkId)).size === a.checks.length, 'INVALID_CHECKS', 'Duplicate check ids');
    ensure(a.checks.every(c => c.passed) && task.spec.requiredChecks.every(id => a.checks.some(c => c.checkId === id && c.passed)), 'CHECKS_FAILED', 'Required automated checks did not pass');
    ensure(a.reviewerVerdict !== 'FAIL' && a.reviewerVerdict !== 'NEEDS_HUMAN' && (!task.spec.reviewerRequired || a.reviewerVerdict === 'PASS'), 'REVIEW_FAILED', 'Required task review did not pass');
    ensure(a.recordedAt <= ctx.now, 'INVALID_ACCEPTANCE_TIME', 'Acceptance cannot be dated in the future');
    ensure(quiescent, 'NOT_QUIESCENT', 'Completion requires confirmed execution settlement');
  }
  return TaskSchema.parse({ ...task, status: to, reason, updatedAt: ctx.now, rowVersion: task.rowVersion + 1,
    execution: to === 'DISPATCHING' ? proof.execution : task.execution,
    quiescent: to === 'DISPATCHING' || to === 'RUNNING' ? false : to === 'COMPLETED' ? true : quiescent,
    submission: to === 'DISPATCHING' ? null : to === 'REVIEW' ? proof.submission ?? null : task.submission,
    acceptanceId: to === 'COMPLETED' ? proof.acceptance?.id : task.acceptanceId,
  });
}
export function eventForStatus(to: TaskStatus): string {
  return ({ PENDING: 'task.pending', READY: 'task.ready', DISPATCHING: 'task.dispatching', RUNNING: 'task.started',
    REVIEW: 'task.review_requested', COMPLETED: 'task.completed', FAILED: 'task.failed', BLOCKED: 'task.blocked',
    PAUSED: 'task.paused', CANCELLED: 'task.cancelled' })[to];
}
