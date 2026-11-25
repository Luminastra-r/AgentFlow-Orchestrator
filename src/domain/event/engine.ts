import { z } from 'zod';
import { Id, Key, Text, Utc } from '../models.js';
import { DomainError, ensure } from '../errors.js';

export const RetryPolicySchema = z.strictObject({ maxAttempts: z.number().int().min(1).max(100), baseDelayMs: z.number().int().min(0).max(86400000), maxDelayMs: z.number().int().min(1).max(86400000), jitter: z.number().min(0).max(1) }).refine(p => p.baseDelayMs <= p.maxDelayMs);
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;
export const defaultRetry: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 10000, jitter: 0.2 };
export const ErrorKind = z.enum(['TRANSIENT_ERROR', 'PERMANENT_ERROR', 'CONFIGURATION_ERROR', 'VALIDATION_ERROR', 'UNKNOWN_ERROR']);
export type ErrorKind = z.infer<typeof ErrorKind>;
export class ConsumerError extends Error {
  constructor(readonly kind: ErrorKind, message: string) { super(message); }
}
export function classify(error: unknown): { kind: ErrorKind; message: string } {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  if (error instanceof ConsumerError) return { kind: error.kind, message };
  if (error instanceof z.ZodError) return { kind: 'VALIDATION_ERROR', message };
  if (error instanceof DomainError) return { kind: error.code === 'CONFLICT' ? 'TRANSIENT_ERROR' : 'VALIDATION_ERROR', message };
  return { kind: 'UNKNOWN_ERROR', message };
}
export function retryDelay(policy: RetryPolicy, attempt: number, random: () => number): number {
  RetryPolicySchema.parse(policy);
  ensure(Number.isInteger(attempt) && attempt > 0, 'INVALID_ATTEMPT', 'Positive attempt required');
  const sample = random(); ensure(sample >= 0 && sample <= 1, 'INVALID_RANDOM', 'Random value must be in [0,1]');
  const base = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(attempt - 1, 30));
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(base * (1 + policy.jitter * (sample * 2 - 1)))));
}
export const ConsumerSpecSchema = z.strictObject({ name: Key, version: Key, eventTypes: z.array(Text).min(1), ordered: z.boolean(), retry: RetryPolicySchema });
export type ConsumerSpec = z.infer<typeof ConsumerSpecSchema>;
export const ConsumerRecordSchema = z.strictObject({ id: Text, spec: ConsumerSpecSchema, fingerprint: Text, cursor: z.number().int().nonnegative(), createdAt: Utc, updatedAt: Utc });
export type ConsumerRecord = z.infer<typeof ConsumerRecordSchema>;
export const ResultSchema = z.strictObject({ outcome: z.enum(['APPLIED', 'NOOP']), detail: Text });
export type ConsumerResult = z.infer<typeof ResultSchema>;
export const JobState = z.enum(['PENDING', 'LEASED', 'RETRY', 'SUCCEEDED', 'DEAD_LETTER', 'CANCELLED']);
const common = {
  id: Id, status: JobState, attemptCount: z.number().int().nonnegative(), replayCount: z.number().int().nonnegative(),
  availableAt: Utc, leaseOwner: Text.nullable(), leaseToken: z.number().int().nonnegative(), leaseExpiresAt: Utc.nullable(),
  lastError: Text.nullable(), errorKind: ErrorKind.nullable(), processedAt: Utc.nullable(), createdAt: Utc, updatedAt: Utc,
  retry: RetryPolicySchema,
};
export const DeliverySchema = z.strictObject({ ...common, eventId: Id, consumerId: Text, aggregateId: Id, aggregateSequence: z.number().int().positive() });
export type Delivery = z.infer<typeof DeliverySchema>;
export const TimerType = z.enum(['delayed_retry', 'task_timeout', 'scheduled_check', 'scheduled_wakeup']);
export const TimerSpecSchema = z.strictObject({ timerType: TimerType, dueAt: Utc, dedupeKey: Text,
  projectId: Id, runId: Id.nullable(), planVersionId: Id.nullable(), aggregateType: z.enum(['project', 'plan', 'plan_version', 'task', 'milestone']), aggregateId: Id,
  payload: z.json(), retry: RetryPolicySchema });
export type TimerSpec = z.infer<typeof TimerSpecSchema>;
export const TimerSchema = z.strictObject({ ...common, spec: TimerSpecSchema, fingerprint: Text, revision: z.number().int().positive(), firedEventId: Id.nullable() });
export type Timer = z.infer<typeof TimerSchema>;
export type Job = Delivery | Timer;
export type JobKind = 'delivery' | 'timer';
export const AttemptSchema = z.strictObject({ id: Id, kind: z.enum(['delivery', 'timer']), jobId: Id, token: z.number().int().positive(), owner: Text,
  attemptNumber: z.number().int().positive(), replayCount: z.number().int().nonnegative(), startedAt: Utc, finishedAt: Utc.nullable(),
  status: z.enum(['CLAIMED', 'SUCCEEDED', 'FAILED', 'EXPIRED', 'RELEASED']), errorKind: ErrorKind.nullable(), error: Text.nullable() });
export type Attempt = z.infer<typeof AttemptSchema>;
export const InboxSchema = z.strictObject({ id: Id, eventId: Id, consumerId: Text, result: ResultSchema, processedAt: Utc });
export type Inbox = z.infer<typeof InboxSchema>;
export const ReplaySchema = z.strictObject({ id: Id, kind: z.enum(['delivery', 'timer']), jobId: Id, source: Text, reason: Text, requestedAt: Utc, previousStatus: JobState, replayCount: z.number().int().nonnegative() });
export type Replay = z.infer<typeof ReplaySchema>;
export const ExternalSchema = z.strictObject({ producer: Key, messageId: Text, fingerprint: Text, eventId: Id, receivedAt: Utc });
export type External = z.infer<typeof ExternalSchema>;
export const WorkerSchema = z.strictObject({ id: Text, state: z.enum(['STARTING', 'RUNNING', 'STOP_REQUESTED', 'STOPPED']), startedAt: Utc, lastSeenAt: Utc, lastError: Text.nullable() });
export type WorkerRecord = z.infer<typeof WorkerSchema>;
export const consumerId = (spec: ConsumerSpec): string => `${spec.name}:${spec.version}`;
export function addMs(time: string, milliseconds: number): string { return new Date(Date.parse(time) + milliseconds).toISOString(); }
