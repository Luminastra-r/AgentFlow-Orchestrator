import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Hash, Id, Text, Utc } from '../../domain/models.js';
import type { ExecutionKernel } from '../execution/kernel.js';

/**
 * A LOCAL_TRUSTED plan confirmation.
 *
 * This is deliberately *not* a signature. In LOCAL_TRUSTED the operator is the
 * same Windows principal that runs the Host, so a signature would add no
 * assurance: anyone able to run the Host could also mint it. What it does give is
 * a durable, hash-bound record that a human approved *this exact plan content*,
 * which the Host re-checks on every start. Upgrading to ISOLATED replaces this
 * with a DPAPI-sealed signed receipt.
 */
export const LocalPlanApprovalSchema = z.strictObject({
  plan_version_id: Id,
  project_id: Id,
  plan_hash: Hash,
  operator: Text,
  operator_sid: Text.optional(),
  recorded_at: Utc,
  scope: z.literal('PLAN_APPROVAL'),
  mode: z.literal('LOCAL_TRUSTED'),
});
export type LocalPlanApproval = z.infer<typeof LocalPlanApprovalSchema>;

export function localApprovalKey(planVersionId: string): string {
  return `local-plan-approval/${planVersionId}`;
}

/** Trusted operator step. Idempotent for the same plan hash: re-running `approve`
 * does not create a second record, but it also never silently accepts a new hash. */
export function recordLocalPlanApproval(kernel: ExecutionKernel, input: unknown): { fresh: boolean; record: LocalPlanApproval } {
  const record = LocalPlanApprovalSchema.parse(input);
  const existing = kernel.store.atomic(tx => tx.repositories.receipts.get(localApprovalKey(record.plan_version_id)));
  if (existing) {
    const parsed = LocalPlanApprovalSchema.safeParse(existing.result);
    if (parsed.success && parsed.data.plan_hash === record.plan_hash) return { fresh: false, record: parsed.data };
  }
  const result = kernel.once('local-plan-approval', localApprovalKey(record.plan_version_id), record, LocalPlanApprovalSchema, () => record);
  return { fresh: result.fresh, record: result.result };
}

export type LocalApprovalRead =
  | { readonly valid: true; readonly record: LocalPlanApproval }
  | { readonly valid: false; readonly reason: string };

/** Read-only Host gate. Never mints a record. */
export function readLocalPlanApproval(kernel: ExecutionKernel, planVersionId: string, planHash: string): LocalApprovalRead {
  const receipt = kernel.store.atomic(tx => tx.repositories.receipts.get(localApprovalKey(Id.parse(planVersionId))));
  if (!receipt) return { valid: false, reason: 'LOCAL_APPROVAL_MISSING' };
  const parsed = LocalPlanApprovalSchema.safeParse(receipt.result);
  if (!parsed.success) return { valid: false, reason: 'LOCAL_APPROVAL_INVALID' };
  if (parsed.data.plan_version_id !== planVersionId) return { valid: false, reason: 'LOCAL_APPROVAL_SCOPE' };
  if (parsed.data.plan_hash !== planHash) return { valid: false, reason: 'LOCAL_APPROVAL_PLAN_MISMATCH' };
  return { valid: true, record: parsed.data };
}

export function approvalDigest(record: LocalPlanApproval): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}
