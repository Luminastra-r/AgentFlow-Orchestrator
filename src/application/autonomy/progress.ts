import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Id, Key, Text } from '../../domain/models.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { Task } from '../../domain/models.js';

/** Deterministic no-progress policy. Repetition counts are diagnosis triggers,
 * never a global Turn/Token cap on normal development. */
export const ProgressPolicySchema = z.strictObject({
  maxRepeatedFailureSignatures: z.number().int().min(1).max(10).default(2),
  maxRepeatedToolFailures: z.number().int().min(1).max(20).default(3),
});
export type ProgressPolicy = z.infer<typeof ProgressPolicySchema>;
export const DEFAULT_PROGRESS_POLICY: ProgressPolicy = ProgressPolicySchema.parse({});

export const ProgressObservationSchema = z.strictObject({
  taskKey: Key,
  attemptId: Id,
  round: z.number().int().min(0),
  gateReasons: z.array(Text),
  failingChecks: z.array(Key),
  passingChecks: z.array(Key),
  failureDetails: z.array(Text),
  sourceDigest: Text,
  scopeFiles: z.array(Text),
  toolFailureSignature: Text.nullable(),
});
export type ProgressObservation = z.infer<typeof ProgressObservationSchema>;

export const ProgressRecordSchema = z.strictObject({
  signature: Text, sourceDigest: Text, failingChecks: z.array(Key), round: z.number().int().min(0),
});
export type ProgressRecord = z.infer<typeof ProgressRecordSchema>;

export interface ProgressEvaluation {
  readonly verdict: 'PROGRESSING' | 'REPEATED_FAILURE' | 'NO_PROGRESS';
  readonly signature: string;
  readonly sourceDigest: string;
  readonly repeated: number;
  readonly reasons: readonly string[];
}

/** Stable signature of "the same failure again": gate reason codes, failing
 * checks, and provider-independent failure text. File paths and line numbers
 * are kept because they identify the exact rejected assertion. */
export function failureSignature(observation: ProgressObservation): string {
  const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 400);
  return createHash('sha256').update(JSON.stringify({
    gate: observation.gateReasons.map(normalize).sort(),
    failing: [...observation.failingChecks].sort(),
    details: observation.failureDetails.map(normalize).sort(),
    tool: observation.toolFailureSignature ? normalize(observation.toolFailureSignature) : null,
  })).digest('hex');
}

/** Compare the current failure against durable history. A changed source tree
 * or a strictly smaller failing-check set is progress; otherwise consecutive
 * identical signatures trigger diagnosis instead of another identical prompt. */
export function evaluateProgress(history: readonly ProgressRecord[], observation: ProgressObservation, policy: ProgressPolicy = DEFAULT_PROGRESS_POLICY): ProgressEvaluation {
  const signature = failureSignature(observation);
  const reasons: string[] = [];
  if (!history.length) return { verdict: 'PROGRESSING', signature, sourceDigest: observation.sourceDigest, repeated: 1, reasons: ['FIRST_OBSERVATION'] };
  const previous = history[history.length - 1]!;
  const sourceChanged = previous.sourceDigest !== observation.sourceDigest;
  reasons.push(sourceChanged ? 'SOURCE_CHANGED' : 'SOURCE_UNCHANGED');
  if (observation.failingChecks.length < previous.failingChecks.length) reasons.push('FEWER_FAILING_CHECKS');
  let repeated = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const record = history[index]!;
    if (record.signature !== signature || record.sourceDigest !== observation.sourceDigest) break;
    repeated++;
  }
  repeated += 1;
  const toolRepeats = observation.toolFailureSignature
    ? history.filter(record => record.signature === signature && record.round < observation.round).length + 1
    : 0;
  if (observation.toolFailureSignature && toolRepeats >= policy.maxRepeatedToolFailures) {
    reasons.push(`TOOL_FAILURE_REPEATED:${toolRepeats}`);
    return { verdict: 'NO_PROGRESS', signature, sourceDigest: observation.sourceDigest, repeated, reasons };
  }
  if (sourceChanged) return { verdict: 'PROGRESSING', signature, sourceDigest: observation.sourceDigest, repeated, reasons };
  if (previous.signature === signature && repeated >= policy.maxRepeatedFailureSignatures) {
    reasons.push(`IDENTICAL_FAILURE_REPEATED:${repeated}`);
    return { verdict: 'NO_PROGRESS', signature, sourceDigest: observation.sourceDigest, repeated, reasons };
  }
  if (repeated > 1) return { verdict: 'REPEATED_FAILURE', signature, sourceDigest: observation.sourceDigest, repeated, reasons };
  return { verdict: 'PROGRESSING', signature, sourceDigest: observation.sourceDigest, repeated, reasons };
}

/** Durable history lives in the existing Evidence table; no second repair log. */
export function loadProgressHistory(kernel: ExecutionKernel, evidence: EvidenceService, attemptId: string): ProgressRecord[] {
  return kernel.store.atomic(tx => tx.list('evidence_records')
    .filter(record => record.attemptId === attemptId && record.evidenceType === 'AUTONOMY_PROGRESS')
    .flatMap(record => {
      const inspected = evidence.inspect(record), parsed = z.object({ record: ProgressRecordSchema }).safeParse(inspected.content);
      return inspected.valid && parsed.success ? [parsed.data.record] : [];
    }))
    .sort((a, b) => a.round - b.round);
}

export function recordProgress(evidence: EvidenceService, task: Task, observation: ProgressObservation, evaluation: ProgressEvaluation, key: string): string {
  const record = ProgressRecordSchema.parse({ signature: evaluation.signature, sourceDigest: evaluation.sourceDigest, failingChecks: observation.failingChecks, round: observation.round });
  const stored = evidence.recorder('SYSTEM_VERIFICATION', 'autonomy-progress-evaluator').record({
    attemptId: observation.attemptId, operationId: null, evidenceType: 'AUTONOMY_PROGRESS',
    content: { taskId: task.id, taskKey: task.spec.key, observation, evaluation: { verdict: evaluation.verdict, repeated: evaluation.repeated, reasons: evaluation.reasons }, record },
  }, key);
  evidence.verify(stored.id);
  return stored.id;
}
