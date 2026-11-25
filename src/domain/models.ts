import { z } from 'zod';
import { ExecutionContractSchema } from './execution/contract.js';

export const Id = z.uuid();
export const Utc = z.iso.datetime({ precision: 3 });
export const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const Text = z.string().trim().min(1).max(4000);
export const Revision = z.number().int().positive();
export const Key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
export const States = ['PENDING', 'READY', 'DISPATCHING', 'RUNNING', 'BLOCKED', 'PAUSED', 'REVIEW', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;
export const TaskStatus = z.enum(States);
export type TaskStatus = z.infer<typeof TaskStatus>;
const Meta = { id: Id, createdAt: Utc, updatedAt: Utc, rowVersion: Revision };
export const ProjectSchema = z.strictObject({ ...Meta, name: Text, repositoryPath: Text }).readonly();
export type Project = z.infer<typeof ProjectSchema>;
export const RunSchema = z.strictObject({ ...Meta, projectId: Id, state: z.enum(['DRAFT', 'ACTIVE', 'PAUSED']), epoch: z.number().int().nonnegative() }).readonly();
export type Run = z.infer<typeof RunSchema>;
export const PlanSchema = z.strictObject({ ...Meta, projectId: Id, runId: Id, name: Text, activeVersionId: Id.nullable() }).readonly();
export type Plan = z.infer<typeof PlanSchema>;
export const TaskCostPolicy = z.enum(['IMMEDIATE', 'DISCOUNT_PREFERRED', 'DISCOUNT_REQUIRED']);
export type TaskCostPolicy = z.infer<typeof TaskCostPolicy>;
export const TaskSpecSchema = z.strictObject({
  key: Key, title: Text, requirementIds: z.array(Text).min(1), expectedOutputs: z.array(Text).min(1),
  requiredChecks: z.array(Key), reviewerRequired: z.boolean(),
  executionContract: ExecutionContractSchema.optional(),
  /** Approved integration gate. Such a task stays PENDING until a durable
   * integration acceptance releases it; explicit evidence beats implicit ordering. */
  integrationGate: Key.optional(),
  /** Approved cost scheduling policy for this Task. This is scheduling intent,
   * not a new Task state; the Task stays READY while a window decision defers it. */
  costPolicy: TaskCostPolicy.optional(),
  /** Approved deadline used by DISCOUNT_PREFERRED to bound how long it may wait. */
  costDeadlineAt: Utc.optional(),
}).readonly();
export type TaskSpec = z.infer<typeof TaskSpecSchema>;
export const DependencySchema = z.strictObject({ predecessor: Key, successor: Key, kind: z.literal('task_completed') }).readonly();
export type TaskDependency = z.infer<typeof DependencySchema>;
export const MilestoneSpecSchema = z.strictObject({ key: Key, title: Text, criteria: z.array(Text).min(1), taskKeys: z.array(Key).min(1) }).readonly();
export const SnapshotSchema = z.strictObject({
  requirements: z.array(Text).min(1), tasks: z.array(TaskSpecSchema).min(1), dependencies: z.array(DependencySchema), milestones: z.array(MilestoneSpecSchema),
}).readonly();
export type PlanSnapshot = z.infer<typeof SnapshotSchema>;
export const ApprovalSchema = z.strictObject({ id: Id, actor: Text, contentHash: Hash, approvedAt: Utc }).readonly();
export const PlanVersionSchema = z.strictObject({
  ...Meta, planId: Id, version: Revision, parentVersionId: Id.nullable(), status: z.enum(['DRAFT', 'APPROVED']),
  contentHash: Hash, snapshot: SnapshotSchema, approval: ApprovalSchema.nullable(),
}).readonly();
export type PlanVersion = z.infer<typeof PlanVersionSchema>;
export const SubmissionSchema = z.strictObject({ snapshotDigest: Hash, artifactEvidenceIds: z.array(Id).min(1) }).readonly();
export const ExecutionSchema = z.strictObject({
  attemptId: Id, epoch: z.number().int().nonnegative(), leaseExpiresAt: Utc, reservationId: Id, resourceLockId: Id,
}).readonly();
export const AcceptanceSchema = z.strictObject({
  id: Id, taskId: Id, specHash: Hash, snapshotDigest: Hash, artifactEvidenceIds: z.array(Id).min(1),
  checks: z.array(z.strictObject({ checkId: Key, passed: z.boolean(), evidenceId: Id })),
  reviewerVerdict: z.enum(['PASS', 'FAIL', 'NEEDS_HUMAN']).nullable(), recordedAt: Utc,
}).readonly();
export type Acceptance = z.infer<typeof AcceptanceSchema>;
export const TaskSchema = z.strictObject({
  ...Meta, projectId: Id, runId: Id, planId: Id, planVersionId: Id, taskRevision: Revision,
  spec: TaskSpecSchema, specHash: Hash, status: TaskStatus, reason: Text.nullable(),
  execution: ExecutionSchema.nullable(), quiescent: z.boolean(), submission: SubmissionSchema.nullable(), acceptanceId: Id.nullable(),
}).readonly();
export type Task = z.infer<typeof TaskSchema>;
export const MilestoneSchema = z.strictObject({
  ...Meta, planVersionId: Id, spec: MilestoneSpecSchema, status: z.enum(['PENDING', 'ACCEPTED']),
  snapshotDigest: Hash.nullable(), reviewEvidenceId: Id.nullable(),
}).readonly();
export type Milestone = z.infer<typeof MilestoneSchema>;
export const TransitionSchema = z.strictObject({
  ...Meta, taskId: Id, from: TaskStatus, to: TaskStatus, eventId: Id, reason: Text, taskRowVersion: Revision,
}).readonly();
export type TaskTransition = z.infer<typeof TransitionSchema>;
export const EventPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('created'), entityId: Id }),
  z.strictObject({ kind: z.literal('version'), versionId: Id, contentHash: Hash }),
  z.strictObject({ kind: z.literal('activation'), previousVersionId: Id.nullable(), versionId: Id, epoch: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('transition'), taskId: Id, from: TaskStatus, to: TaskStatus, taskRowVersion: Revision, reason: Text }),
  z.strictObject({ kind: z.literal('submission'), taskId: Id, snapshotDigest: Hash }),
  z.strictObject({ kind: z.literal('milestone'), milestoneId: Id, snapshotDigest: Hash, reviewEvidenceId: Id }),
  z.strictObject({ kind: z.literal('timer'), timerId: Id, timerType: z.enum(['delayed_retry', 'task_timeout', 'scheduled_check', 'scheduled_wakeup']), body: z.json() }),
  z.strictObject({ kind: z.literal('external'), producer: Key, messageId: Text, body: z.json() }),
  z.strictObject({ kind: z.literal('execution'), entityId: z.uuid(), entityType: z.string(), status: z.string(), detail: z.string() }),
]);
export const DomainEventSchema = z.strictObject({
  id: Id, eventType: Text, aggregateType: z.enum(['project', 'plan', 'plan_version', 'task', 'milestone']), aggregateId: Id,
  projectId: Id, runId: Id.nullable(), planVersionId: Id.nullable(), aggregateSequence: Revision,
  payload: EventPayloadSchema, occurredAt: Utc, recordedAt: Utc, idempotencyKey: Text, schemaVersion: z.literal(1),
  producerId: z.literal('agentflow-core'), correlationId: Text, causationId: Text.nullable(),
}).readonly();
export type DomainEvent = z.infer<typeof DomainEventSchema>;
export interface PlanDiff { readonly added: readonly string[]; readonly removed: readonly string[]; readonly changed: readonly string[]; readonly dependenciesChanged: boolean; readonly milestonesChanged: boolean; readonly requirementsChanged: boolean }

export const ProofSchema = z.strictObject({
  execution: ExecutionSchema.optional(), acceptedAttemptId: Id.optional(), completionClaim: z.boolean().optional(),
  submission: SubmissionSchema.optional(), acceptance: AcceptanceSchema.optional(),
  quiescent: z.boolean().optional(), retryAuthorized: z.boolean().optional(), blockResolved: z.boolean().optional(),
});
export type TransitionProof = z.infer<typeof ProofSchema>;
