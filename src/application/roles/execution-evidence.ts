import { z } from 'zod';
import { Id, Text } from '../../domain/models.js';
import type { ExternalOperation, ExecutionEvidence } from '../../domain/execution/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { ExecutionGate } from '../execution/gate.js';

/** A trusted application lookup, never a Worker-supplied identity envelope. */
export interface InvocationEvidenceLookup {
    get(id: string, projectId: string): {
        invocation: {
            invocation_id: string;
            role_contract_id: string;
            handoff_id?: string | null | undefined;
            scope: {
                project_id: string;
                plan_version_id: string;
                task_id: string;
                attempt_id: string | null;
                execution_generation: number;
            };
        };
        operation: ExternalOperation | null;
        session?: { id:string; externalSessionId:string|null; status:string } | null;
        dispatch?: { id:string; sessionId:string; binding:{operationId:string} } | null;
    };
}
const ResultInput = z.strictObject({ invocation_id: Id, project_id: Id, summary: Text, evidence_ids: z.array(Id) });
export type RoleExecutionResultInput = z.infer<typeof ResultInput>;

/** Binds existing evidence to a durable invocation; does not promote Agent claims. */
export class RoleExecutionEvidenceService {
    constructor(readonly kernel: ExecutionKernel, readonly evidence: EvidenceService, readonly gate: ExecutionGate, readonly invocations: InvocationEvidenceLookup) { }

    collect(input: RoleExecutionResultInput, key: string): ExecutionEvidence {
        const parsed = ResultInput.parse(input), found = this.invocations.get(parsed.invocation_id, parsed.project_id);
        const invocation = found.invocation, scope = invocation.scope, operation = found.operation;
        ensure(invocation.invocation_id === parsed.invocation_id && scope.project_id === parsed.project_id, 'INVOCATION_OWNER', 'Invocation lookup returned a different owner');
        ensure(scope.attempt_id && operation, 'INVOCATION_NOT_DISPATCHED', 'A prepared or deferred invocation cannot report execution results');
        const attemptId = scope.attempt_id;
        const refs = this.kernel.store.atomic(tx => {
            const attempt = tx.get('task_attempts', attemptId), op = tx.get('external_operations', operation.id), role = tx.get('role_contract_versions', invocation.role_contract_id);
            ensure(attempt.projectId === scope.project_id && attempt.planVersionId === scope.plan_version_id && attempt.taskId === scope.task_id && attempt.executionGeneration === scope.execution_generation, 'INVOCATION_OWNER', 'Invocation Attempt scope mismatch');
            ensure(op.attemptId === attemptId && op.requestFingerprint === operation.requestFingerprint && op.dispatchCount > 0, 'INVOCATION_NOT_DISPATCHED', 'Result requires a matching dispatched Operation');
            ensure(role.project_id === scope.project_id && role.permission_scope.task_ids.includes(scope.task_id), 'INVOCATION_OWNER', 'Role belongs to a different scope');
            if (invocation.handoff_id) {
                const handoff = tx.get('handoff_contracts', invocation.handoff_id);
                ensure(handoff.project_id === scope.project_id && handoff.plan_version_id === scope.plan_version_id && handoff.task_id === scope.task_id && handoff.attempt_id === attemptId && handoff.execution_generation === scope.execution_generation && handoff.target_role_contract_id === role.id, 'INVOCATION_OWNER', 'Handoff result scope mismatch');
            }
            return [...new Set(parsed.evidence_ids)].sort().map(id => {
                const e = tx.get('evidence_records', id);
                this.evidence.assertOwnership(tx, e);
                ensure(e.attemptId === attemptId, 'WRONG_EVIDENCE_OWNER', 'Result references evidence from another Attempt');
                const checked = this.evidence.inspect(e);
                // Failed and revoked records stay visible to the original Gate;
                // the receipt records their condition without upgrading trust.
                return { id: e.id, hash: e.contentHash, source: e.evidenceSource, valid: checked.valid, reason: checked.reason };
            });
        });
        const claim = this.evidence.recorder('AGENT_SELF_REPORT', 'role-execution-result').record({ attemptId, operationId: operation.id, evidenceType: 'AGENT_SELF_REPORT', content: { invocation_id: parsed.invocation_id, summary: parsed.summary } }, `${key}/claim`);
        return this.evidence.recorder('SYSTEM_VERIFICATION', 'role-result-attribution').record({ attemptId, operationId: operation.id, evidenceType: 'ROLE_INVOCATION_RESULT_RECEIPT', content: {
            invocation_id: parsed.invocation_id, project_id: scope.project_id, plan_version_id: scope.plan_version_id, task_id: scope.task_id, attempt_id: attemptId,
            execution_generation: scope.execution_generation, role_contract_id: invocation.role_contract_id, handoff_id: invocation.handoff_id ?? null,
            operation_id: operation.id, claim_evidence_id: claim.id, evidence_references: refs,
            authority: 'ATTRIBUTION_ONLY',
        } }, `${key}/receipt`);
    }

    evaluate(input: RoleExecutionResultInput, key: string) {
        const receipt = this.collect(input, key);
        // Gate inspects the complete original evidence set and live execution
        // head. A late result remains attached to its old Attempt and is rejected.
        const receiptAttemptId = receipt.attemptId;
        ensure(receiptAttemptId, 'INVOCATION_OWNER', 'Execution result evidence must be Attempt-scoped');
        const gate = this.gate.submit(receiptAttemptId, input.summary, `${key}/gate`);
        return { receipt, gate };
    }
}
