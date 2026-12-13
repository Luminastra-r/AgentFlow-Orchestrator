import { z } from 'zod';
import { Hash, Id, Text } from '../../domain/models.js';
import type { ExecutionKernel } from '../execution/kernel.js';

// The content is approved only when its hash is a requirement of the approved
// plan snapshot. This is an association, not another approval state machine.
export const DeliveryContractSchema = z.strictObject({
  projectId: Id, version: z.number().int().positive(),
  originalGoalReference: Text, goalStatement: Text,
  inScope: z.array(Text), outOfScope: z.array(Text), createPaths: z.array(Text).optional(),
  requiredDeliverables: z.array(Text).min(1), milestoneRequirements: z.array(Text).min(1),
  integrationRequirements: z.array(Text).min(1), finalAcceptanceCriteria: z.array(Text).min(1),
  requiredToolCapabilities: z.array(Text), workflowPolicyReference: Text,
  workspacePolicyReference: Text, budgetPolicyReference: Text, securityPolicyReference: Text,
  humanFinalApprovalRequired: z.boolean(), supersedesReference: Text.nullable(),
});
export type DeliveryContract = z.infer<typeof DeliveryContractSchema>;
export const CONTRACT_MARKER = 'delivery-contract-sha256:';

export function assessContract(kernel: ExecutionKernel, value: unknown, planVersionId: string) {
  const contract = DeliveryContractSchema.parse(value);
  Id.parse(planVersionId);
  const contentHash = Hash.parse(kernel.runtime.hash(contract));
  return kernel.store.atomic(tx => {
    const version = tx.repositories.versions.get(planVersionId);
    const plan = tx.repositories.plans.get(version.planId);
    const reasons: string[] = [];
    if (plan.projectId !== contract.projectId) reasons.push('Project mismatch');
    if (version.status !== 'APPROVED' || !version.approval || version.approval.contentHash !== version.contentHash || kernel.runtime.hash(version.snapshot) !== version.contentHash) reasons.push('Plan approval is missing or invalid');
    if (plan.activeVersionId !== version.id) reasons.push('Plan version is not active');
    const markers = version.snapshot.requirements.filter(x => x.startsWith(CONTRACT_MARKER));
    if (markers.length !== 1 || markers[0] !== CONTRACT_MARKER + contentHash) reasons.push('Approved plan does not bind this contract hash');
    return { contract, contentHash, effective: reasons.length === 0, approval: reasons.length === 0 ? version.approval : null, reasons };
  });
}
