import { z } from 'zod';
import { RoleContractSchema,ContextSourceSchema,RoleContextPackageSchema,AgentHandoffContractSchema } from '../role-context.js';
import { Id, Key, Text, Utc, Hash, Revision } from '../models.js';
export { ExecutionContractSchema } from './contract.js';
export type { ExecutionContract } from './contract.js';
const meta = { id: Id, rowVersion: Revision, createdAt: Utc, updatedAt: Utc };
export const AttemptStatus = z.enum(['CREATED', 'PREPARING', 'DISPATCHING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'UNKNOWN', 'CANCELLED']);
export type AttemptStatus = z.infer<typeof AttemptStatus>;
export const TaskAttemptSchema = z.strictObject({ ...meta, taskId: Id, projectId: Id, planVersionId: Id, attemptNumber: Revision, executionGeneration: Revision, runEpoch: Revision,
    assignedRole: Key, agentAdapterId: Text.nullable(), agentSessionId: Text.nullable(), status: AttemptStatus,
    startedAt: Utc.nullable(), endedAt: Utc.nullable(), failureReason: Text.nullable(), contractHash: Hash });
export type TaskAttempt = z.infer<typeof TaskAttemptSchema>;
export const HeadSchema = z.strictObject({ ...meta, taskId: Id, attemptId: Id, generation: Revision });
export type ExecutionHead = z.infer<typeof HeadSchema>;
export const OperationStatus = z.enum(['PREPARED', 'DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'RECONCILING', 'MANUAL_REVIEW', 'CANCELLED']);
export type OperationStatus = z.infer<typeof OperationStatus>;
export const ReconciliationOutcome = z.enum(['CONFIRMED_SUCCEEDED', 'CONFIRMED_FAILED', 'CONFIRMED_NOT_SENT', 'STILL_UNKNOWN', 'MANUAL_REVIEW_REQUIRED']);
/** A task-scoped operation names its Attempt; a project-scoped planning
 * operation names its Project instead. Both still share one reservation and
 * ledger, so no second cost book exists. */
export const OperationSchema = z.strictObject({ ...meta, executionRoleId:Key.optional(),roleContractId:Id.optional(),invocationId:Id.optional(), attemptId: Id.optional(), projectId: Id.optional(), operationType: Key, provider: Text, modelId: Text.nullable(), idempotencyKey: Text, requestFingerprint: Hash,
    status: OperationStatus, dispatchStartedAt: Utc.nullable(), acknowledgedAt: Utc.nullable(), firstTokenAt: Utc.optional(), usageReceivedAt: Utc.optional(), lastObservedAt: Utc.optional(), completedAt: Utc.nullable(), externalOperationId: Text.nullable(),
    retrySafety: z.enum(['IDEMPOTENT', 'QUERYABLE', 'UNSAFE']), reconciliationStatus: ReconciliationOutcome.nullable(), errorCode: Text.nullable(), errorMessage: Text.nullable(),
    dispatchCount: z.number().int().nonnegative(), maxDispatches: z.number().int().min(1).max(10), dispatchToken: z.number().int().nonnegative(), dispatchLeaseExpiresAt: Utc.nullable(),
    paid: z.boolean(), pricingSnapshotId: Id.nullable(), reservationId: Id.nullable() }).refine(operation => (operation.attemptId === undefined) !== (operation.projectId === undefined), { message: 'Operation must be either task-scoped or project-scoped' });
export type ExternalOperation = z.infer<typeof OperationSchema>;
export const EvidenceSource = z.enum(['AGENT_SELF_REPORT', 'RUNTIME_OBSERVATION', 'PROVIDER_CONFIRMATION', 'SYSTEM_VERIFICATION', 'HUMAN_CONFIRMATION']);
export type EvidenceSource = z.infer<typeof EvidenceSource>;
export const EvidenceSchema = z.strictObject({ ...meta, projectId: Id, planVersionId: Id.optional(), taskId: Id.optional(), attemptId: Id.optional(), operationId: Id.nullable(), evidenceType: Key,
    evidenceSource: EvidenceSource, issuer: Text, verificationStatus: z.enum(['UNVERIFIED', 'VERIFIED', 'FAILED', 'REVOKED']), storageUri: Text, contentHash: Hash, mediaType: Text,
    fileSize: z.number().int().nonnegative().safe(), verifiedAt: Utc.nullable(), expiresAt: Utc.nullable() })
    .refine(evidence => evidence.attemptId !== undefined ? evidence.taskId !== undefined && evidence.planVersionId !== undefined : evidence.taskId === undefined && evidence.planVersionId === undefined, { message: 'Evidence must be either task-scoped or project-scoped' });
export type ExecutionEvidence = z.infer<typeof EvidenceSchema>;
export const Units = z.number().int().nonnegative().safe();
export const UsageSchema = z.strictObject({ inputTokens: Units, outputTokens: Units, cachedTokens: Units }).refine(u => u.cachedTokens <= u.inputTokens);
export type Usage = z.infer<typeof UsageSchema>;
export const PricingSchema = z.strictObject({ ...meta, provider: Text, modelId: Text, currency: z.string().regex(/^[A-Z]{3}$/), unitsPerCurrency: Revision,
    inputPrice: Units, outputPrice: Units, cachedInputPrice: Units, tokensPerPriceUnit: Revision, effectiveAt: Utc, pricingVersion: Text, pricingProfileId: Text.optional(), effectiveTo: Utc.optional(), pricingSource: Text.optional(), verification: z.enum(['VERIFIED','UNVERIFIED']).optional() });
export type PricingSnapshot = z.infer<typeof PricingSchema>;
export const AccountSchema = z.strictObject({ ...meta, projectId: Id, scope: z.enum(['PROJECT', 'PLAN_VERSION', 'TASK', 'ATTEMPT', 'ROLE', 'MODEL']), scopeId: Text, parentId: Id.nullable(),
    currency: z.string().regex(/^[A-Z]{3}$/), unitsPerCurrency: Revision, hardLimit: Units, reservationLimit: Units, warningThresholdBps: z.number().int().min(0).max(10000), unknownCostPolicy: z.enum(['BLOCK_NEW', 'HOLD_AND_CONTINUE']) });
export type BudgetAccount = z.infer<typeof AccountSchema>;
export const ReservationSchema = z.strictObject({ ...meta, operationId: Id, accountIds: z.array(Id).min(1), amount: Units, actualCost: Units.nullable(), status: z.enum(['HELD', 'UNKNOWN', 'SETTLED']), currency: Text, pricingSnapshotId: Id, round: Revision });
export type BudgetReservation = z.infer<typeof ReservationSchema>;
export const LedgerSchema = z.strictObject({ ...meta, roleId:Key.optional(), reservationId: Id, projectId: Id, taskId: Id.optional(), attemptId: Id.optional(), operationId: Id, modelProvider: Text, modelId: Text,
    inputTokens: Units.nullable(), outputTokens: Units.nullable(), cachedTokens: Units.nullable(), estimatedCost: Units, actualCost: Units.nullable(), currency: Text, pricingSnapshotId: Id,
    usageStatus: z.enum(['ESTIMATED', 'UNKNOWN', 'CONFIRMED']), kind: z.enum(['RESERVE', 'UNKNOWN', 'SETTLE']), sourceEvidenceId: Id.nullable() })
    .refine(entry => entry.attemptId !== undefined ? entry.taskId !== undefined : entry.taskId === undefined, { message: 'Ledger entry must be either task-scoped or project-scoped' });
export type LedgerEntry = z.infer<typeof LedgerSchema>;
export const ReconciliationSchema = z.strictObject({ ...meta, operationId: Id, outcome: ReconciliationOutcome, basisEvidenceIds: z.array(Id).min(1), queriedAt: Utc, detail: Text });
export type ReconciliationRecord = z.infer<typeof ReconciliationSchema>;
export const GateResultSchema = z.strictObject({ ...meta, attemptId: Id, taskId: Id, acceptanceId: Id.nullable(), status: z.enum(['ACCEPTED', 'REJECTED', 'INCOMPLETE', 'UNKNOWN', 'MANUAL_REVIEW_REQUIRED']),
    reasons: z.array(Text), evidenceIds: z.array(Id), checkedTaskVersion: Revision });
export type GateResult = z.infer<typeof GateResultSchema>;
export const IncidentSchema = z.strictObject({ ...meta, projectId: Id, planVersionId: Id, taskId: Id, attemptId: Id, operationId: Id.nullable(),
    expectedOperations: z.record(Key, Units), actualOperations: z.record(Key, Units), missingEvidence: z.array(Text), failedEvidence: z.array(Id), unknownOperations: z.array(Id),
    budgetStatus: z.array(z.strictObject({ reservationId: Id, status: Text, amount: Units, actualCost: Units.nullable() })), agentSelfReport: z.array(Id), observedExecutionFacts: z.array(Id),
    relevantEventIds: z.array(Id), relevantErrorRecords: z.array(Text), recoveryOptions: z.array(Text) });
export type IncidentContext = z.infer<typeof IncidentSchema>;
export const ModelObservationSchema=z.strictObject({...meta,operationId:Id,node:Text,providerRequestId:Text.nullable(),observedAt:Utc});
export const BudgetAdjustmentSchema=z.strictObject({...meta,reservationId:Id,operationId:Id,delta:z.number().int().safe(),sourceEvidenceId:Id,reason:Text,currency:Text});
export const UsageConflictSchema=z.strictObject({...meta,operationId:Id,sourceEvidenceId:Id,reason:Text});
export const entitySchemas = { role_contract_versions:RoleContractSchema,context_source_references:ContextSourceSchema,context_package_records:RoleContextPackageSchema,handoff_contracts:AgentHandoffContractSchema,model_observations:ModelObservationSchema,budget_adjustments:BudgetAdjustmentSchema,model_usage_conflicts:UsageConflictSchema, task_attempts: TaskAttemptSchema, execution_heads: HeadSchema, external_operations: OperationSchema, evidence_records: EvidenceSchema,
    pricing_snapshots: PricingSchema, budget_accounts: AccountSchema, budget_reservations: ReservationSchema, budget_ledger_entries: LedgerSchema,
    operation_reconciliations: ReconciliationSchema, execution_gate_results: GateResultSchema, incident_contexts: IncidentSchema };
export type ExecutionEntities = {
    [K in keyof typeof entitySchemas]: z.infer<(typeof entitySchemas)[K]>;
};
export type ExecutionTable = keyof ExecutionEntities;

