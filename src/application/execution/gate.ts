import { z } from 'zod';
import { Core } from '../core.js';
import { Hash, Id, Text } from '../../domain/models.js';
import { GateResultSchema, IncidentSchema, type GateResult, type TaskAttempt, type IncidentContext } from '../../domain/execution/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import type { ExecutionKernel } from './kernel.js';
import type { AttemptService } from './attempts.js';
import type { EvidenceService } from './evidence.js';
import { resolveResultSet } from '../roles/result-sets.js';
export class ExecutionGate {
    private readonly agentRecorder;
    constructor(readonly kernel: ExecutionKernel, readonly evidence: EvidenceService, readonly attempts: AttemptService) { this.agentRecorder = evidence.recorder('AGENT_SELF_REPORT', 'agent-completion-report'); }
    snapshot(attemptId: string): string { return this.kernel.store.atomic(tx => this.snapshotIn(tx, attemptId)); }
    private snapshotIn(tx: ExecutionTransaction, attemptId: string): string { const current=resolveResultSet(tx,this.evidence,attemptId,v=>this.kernel.runtime.hash(v));if(current)return current.snapshotDigest;return this.kernel.runtime.hash(tx.list('evidence_records').filter(e => e.attemptId === attemptId && e.evidenceType === 'FILE_ARTIFACT').map(e => ({ id: e.id, hash: e.contentHash })).sort((a, b) => a.id.localeCompare(b.id))); }
    submit(attemptId: string, selfReport: string, key: string, reviewTrustMode: 'TEST_ONLY' | 'PRODUCTION' = 'TEST_ONLY'): GateResult {
        Id.parse(attemptId);
        Text.parse(selfReport);
        this.agentRecorder.record({ attemptId, operationId: null, evidenceType: 'AGENT_SELF_REPORT', content: { report: selfReport } }, `${key}/self-report`);
        return this.kernel.command('gate', key, { attemptId, selfReport }, GateResultSchema, tx => {
            let attempt = tx.get('task_attempts', attemptId), task = tx.repositories.tasks.get(attempt.taskId);
            const resultSet=resolveResultSet(tx,this.evidence,attemptId,v=>this.kernel.runtime.hash(v));
            const allRecords=tx.list('evidence_records').filter(e=>e.attemptId===attemptId);
            const contract = task.spec.executionContract, records = allRecords.filter(e=>!resultSet||!['FILE_ARTIFACT','FILE_MANIFEST','TEST_REPORT'].includes(e.evidenceType)||resultSet.selectedEvidenceIds.includes(e.id)), ops = tx.list('external_operations').filter(o => o.attemptId === attemptId);
            const reasons: string[] = [], failed: string[] = [], missing: string[] = [], counts: Record<string, number> = Object.fromEntries((contract?.expectedOperationTypes ?? []).map(type => [type, 0]));
            let state: GateResult['status'] = 'ACCEPTED';
            const priority: Record<GateResult['status'], number> = { ACCEPTED: 0, INCOMPLETE: 1, UNKNOWN: 2, MANUAL_REVIEW_REQUIRED: 3, REJECTED: 4 };
            const reject = (status: GateResult['status'], reason: string): void => { reasons.push(reason); if (priority[status] > priority[state])
                state = status; };
            for(const reason of resultSet?.reasons??[])reject('REJECTED',reason);
            if(resultSet?.reviewVerdict==='REQUEST_CHANGES')reject('REJECTED','Current Reviewer findings require changes');
            const stale = !this.kernel.active(tx, attempt) || ['INTERRUPTED', 'FAILED', 'CANCELLED'].includes(attempt.status);
            if (stale)
                reject('REJECTED', 'Attempt is not current; old version/generation results are historical only');
            if (!contract || this.kernel.runtime.hash(contract) !== attempt.contractHash)
                reject('REJECTED', 'Execution contract missing or different from Attempt snapshot');
            const checked = records.map(e => { this.evidence.assertOwnership(tx, e); const result = this.evidence.inspect(e); if (!result.valid) {
                failed.push(e.id);
                reject('REJECTED', `Evidence ${e.id}: ${result.reason}`);
            } return { e, result }; });
            const trusted = checked.filter(x => x.result.valid && x.e.evidenceSource !== 'AGENT_SELF_REPORT');
            const stopped = resultSet?resultSet.currentQuiescent:trusted.some(x => {
                if (x.e.evidenceType !== 'AGENT_EXECUTION_LOG' || !['RUNTIME_OBSERVATION', 'SYSTEM_VERIFICATION'].includes(x.e.evidenceSource))
                    return false;
                const p = z.object({ attemptId: Id, quiescent: z.literal(true) }).safeParse(x.result.content);
                return p.success && p.data.attemptId === attemptId;
            });
            if (!stopped) {
                missing.push('AGENT_EXECUTION_LOG:quiescent');
                reject('INCOMPLETE', 'Runtime has not confirmed execution quiescence');
            }
            for (const op of ops)
                if (op.status === 'SUCCEEDED') {
                    const proof = trusted.some(x => {
                        if (x.e.operationId !== op.id || !['MODEL_INVOCATION_RECORD', 'TOOL_EXECUTION_RECORD', 'OPERATION_RECONCILIATION'].includes(x.e.evidenceType) || !['PROVIDER_CONFIRMATION', 'RUNTIME_OBSERVATION', 'HUMAN_CONFIRMATION'].includes(x.e.evidenceSource))
                            return false;
                        const result = z.object({ operationId: Id, provider: Text, requestFingerprint: Hash, status: z.string().optional(), outcome: z.string().optional() }).safeParse(x.result.content);
                        return result.success && result.data.operationId === op.id && result.data.provider === op.provider && result.data.requestFingerprint === op.requestFingerprint && (result.data.status === 'SUCCEEDED' || result.data.outcome === 'CONFIRMED_SUCCEEDED');
                    });
                    if (proof)
                        counts[op.operationType] = (counts[op.operationType] ?? 0) + 1;
                }
            const unknown = ops.filter(o => ['PREPARED', 'DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'UNKNOWN', 'RECONCILING'].includes(o.status));
            if (unknown.length)
                reject('UNKNOWN', 'External operations are still active or unknown');
            if (ops.some(o => o.status === 'MANUAL_REVIEW'))
                reject('MANUAL_REVIEW_REQUIRED', 'An operation requires manual reconciliation');
            const artifacts = trusted.filter(x => x.e.evidenceType === 'FILE_ARTIFACT');
            if (!artifacts.length) {
                missing.push('FILE_ARTIFACT');
                reject('INCOMPLETE', 'No trusted output artifacts');
            }
            if (contract) {
                for (const type of new Set([...contract.requiredOperationTypes, ...Object.keys(contract.minimumSuccessfulOperations)])) {
                    const minimum = Math.max(contract.requiredOperationTypes.includes(type) ? 1 : 0, contract.minimumSuccessfulOperations[type] ?? 0);
                    if ((counts[type] ?? 0) < minimum)
                        reject('INCOMPLETE', `Required ${type}: ${minimum}, observed ${counts[type] ?? 0}`);
                }
                if (contract.maximumOperationCount !== undefined && ops.length > contract.maximumOperationCount)
                    reject('REJECTED', 'Operation count exceeds contract');
                for (const type of contract.requiredEvidenceTypes)
                    if (!trusted.some(x => x.e.evidenceType === type)) {
                        missing.push(type);
                        reject('INCOMPLETE', `Required evidence missing: ${type}`);
                    }
                if (contract.expectedOutputCount !== undefined && artifacts.length !== contract.expectedOutputCount)
                    reject('INCOMPLETE', 'Output count does not match contract');
                if (contract.completionConditions.requireInputOutputMapping) {
                    const manifest = trusted.find(x => x.e.evidenceType === 'FILE_MANIFEST');
                    const parsed = z.object({ inputs: z.array(z.object({ id: Text, contentHash: Hash })), outputs: z.array(z.object({ inputId: Text, evidenceId: Id })), counts: z.object({ files: z.number(), segments: z.number(), fragments: z.number() }).optional() }).safeParse(manifest?.result.content);
                    if (!parsed.success)
                        reject('INCOMPLETE', 'Verifiable input/output manifest missing');
                    else {
                        const m = parsed.data, inputs = new Map(m.inputs.map(i => [i.id, i.contentHash]));
                        if (inputs.size !== m.inputs.length || m.inputs.length !== m.outputs.length || new Set(m.outputs.map(o => o.inputId)).size !== m.outputs.length || m.outputs.length !== artifacts.length || new Set(m.outputs.map(o => o.evidenceId)).size !== artifacts.length)
                            reject('REJECTED', 'Manifest contains duplicate/missing inputs or outputs');
                        for (const out of m.outputs) {
                            const artifact = artifacts.find(x => x.e.id === out.evidenceId), body = z.object({ inputId: Text, inputHash: Hash }).safeParse(artifact?.result.content);
                            if (!body.success || body.data.inputId !== out.inputId || body.data.inputHash !== inputs.get(out.inputId))
                                reject('REJECTED', 'Input/output evidence association mismatch');
                        }
                        if (contract.inputManifest && this.kernel.runtime.hash([...m.inputs].sort((a, b) => a.id.localeCompare(b.id))) !== this.kernel.runtime.hash([...contract.inputManifest].sort((a, b) => a.id.localeCompare(b.id))))
                            reject('REJECTED', 'Manifest differs from approved input snapshot');
                        if (contract.processingCounts && this.kernel.runtime.hash(m.counts ?? null) !== this.kernel.runtime.hash(contract.processingCounts))
                            reject('REJECTED', '30/160/759 processing coverage metadata mismatch');
                    }
                }
                const reports = trusted.filter(x => x.e.evidenceType === 'TEST_REPORT').map(x => z.object({ checkId: Text, passed: z.boolean(), snapshotDigest: Hash }).safeParse(x.result.content));
                const snapshot = this.snapshotIn(tx, attemptId), checks = reports.filter(p => p.success).map(p => p.data);
                if (checks.some(c => !c.passed || c.snapshotDigest !== snapshot))
                    reject('REJECTED', 'Automated checks failed or target the wrong snapshot');
                if ((contract.completionConditions.requireTests && !checks.length) || task.spec.requiredChecks.some(c => !checks.some(r => r.checkId === c && r.passed && r.snapshotDigest === snapshot)))
                    reject('INCOMPLETE', 'Required automated check evidence missing');
                if (contract.completionConditions.requireSettledCosts && tx.list('budget_reservations').some(r => ops.some(o => o.id === r.operationId) && r.status !== 'SETTLED'))
                    reject('UNKNOWN', 'Operation cost has not been reconciled');
            }
            if (task.spec.reviewerRequired) {
                if (!resultSet || resultSet.reviewVerdict !== 'PASS')
                    reject('MANUAL_REVIEW_REQUIRED', resultSet ? 'Independent semantic Reviewer is required; a verified review of the current result set is missing' : 'Independent semantic Reviewer is required and is not implemented in Phase 1C');
                else if (reviewTrustMode === 'PRODUCTION' && resultSet.reviewerSource !== 'REAL_INDEPENDENT_REVIEWER')
                    reject('MANUAL_REVIEW_REQUIRED', `Reviewer source ${resultSet.reviewerSource ?? 'REVIEWER_UNKNOWN'} cannot satisfy a production-independent review`);
            }
            if (!stale) {
                const core = new Core(tx.application, this.kernel.runtime);
                const submission = artifacts.length ? { snapshotDigest: this.snapshotIn(tx, attemptId), artifactEvidenceIds: artifacts.map(x => x.e.id) } : undefined;
                if (task.status === 'RUNNING')
                    task = core.transition(task.id, task.rowVersion, 'REVIEW', 'Agent completion claim received', submission ? { completionClaim: true, submission } : { completionClaim: true }, `${key}/review`);
                else if (task.status === 'REVIEW' && submission)
                    task = core.recordSubmission(task.id, task.rowVersion, submission, `${key}/submission`);
                else if (task.status !== 'REVIEW' && state === 'ACCEPTED')
                    reject('REJECTED', 'Task is not eligible for result acceptance');
            }
            const accepted = state === 'ACCEPTED', acceptanceId = accepted ? this.kernel.runtime.id() : null;
            const gate = GateResultSchema.parse({ ...this.kernel.meta(), attemptId, taskId: task.id, acceptanceId, status: state, reasons, evidenceIds: records.map(e => e.id), checkedTaskVersion: task.rowVersion });
            tx.insert('execution_gate_results', gate);
            if (accepted) {
                ensure(acceptanceId && task.submission, 'ACCEPTANCE_REQUIRED', 'Missing acceptance submission');
                attempt = this.attempts.moveIn(tx, attempt, 'SUCCEEDED');
                new Core(tx.application, this.kernel.runtime).transition(task.id, task.rowVersion, 'COMPLETED', 'Execution evidence gate accepted', { quiescent: true, acceptance: { id: acceptanceId, taskId: task.id, specHash: task.specHash,
                        snapshotDigest: task.submission.snapshotDigest, artifactEvidenceIds: task.submission.artifactEvidenceIds, checks: task.spec.requiredChecks.map(checkId => ({ checkId, passed: true, evidenceId: trusted.find(x => x.e.evidenceType === 'TEST_REPORT' && z.object({ checkId: Text }).safeParse(x.result.content).data?.checkId === checkId)?.e.id ?? gate.id })), reviewerVerdict: resultSet?.reviewVerdict==='PASS'?'PASS':null, recordedAt: this.kernel.runtime.now() } }, `${key}/complete`);
            }
            this.kernel.emit(tx, attempt, accepted ? 'execution.accepted' : 'execution.rejected', gate.id, 'gate', state, reasons.join('; ') || 'Automatic gate passed');
            if (!accepted)
                this.incidentIn(tx, attempt, counts, missing, failed, [...unknown.map(o => o.id), ...ops.filter(o => o.status === 'MANUAL_REVIEW').map(o => o.id)], reasons);
            return gate;
        });
    }
    private incidentIn(tx: ExecutionTransaction, a: TaskAttempt, counts: Record<string, number>, missing: string[], failed: string[], unknown: string[], errors: string[]): IncidentContext {
        const operations = tx.list('external_operations').filter(o => o.attemptId === a.id), evidence = tx.list('evidence_records').filter(e => e.attemptId === a.id), task = tx.repositories.tasks.get(a.taskId);
        const incident = IncidentSchema.parse({ ...this.kernel.meta(), projectId: a.projectId, planVersionId: a.planVersionId, taskId: a.taskId, attemptId: a.id, operationId: unknown[0] ?? null,
            expectedOperations: task.spec.executionContract?.minimumSuccessfulOperations ?? {}, actualOperations: counts, missingEvidence: missing, failedEvidence: failed, unknownOperations: unknown,
            budgetStatus: tx.list('budget_reservations').filter(r => operations.some(o => o.id === r.operationId)).map(r => ({ reservationId: r.id, status: r.status, amount: r.amount, actualCost: r.actualCost })),
            agentSelfReport: evidence.filter(e => e.evidenceSource === 'AGENT_SELF_REPORT').map(e => e.id), observedExecutionFacts: evidence.filter(e => e.evidenceSource !== 'AGENT_SELF_REPORT').map(e => e.id),
            relevantEventIds: tx.repositories.events.list(a.taskId).filter(e => e.planVersionId === a.planVersionId && (e.correlationId === a.id || (e.payload.kind !== 'execution' && e.recordedAt >= a.createdAt))).map(e => e.id), relevantErrorRecords: errors,
            recoveryOptions: unknown.length ? ['Query provider using operation identity before retry', 'Keep unknown cost reservation', 'Request manual review when query is unavailable'] : ['Inspect missing/failed evidence and contract', 'Create a new authorized Attempt after isolation; do not change the approved plan automatically'] });
        tx.insert('incident_contexts', incident);
        return incident;
    }
    incidents(attemptId?: string) { return this.kernel.store.atomic(tx => tx.list('incident_contexts').filter(i => !attemptId || i.attemptId === attemptId)); }
    markdown(id: string): string {
        const i = this.kernel.store.atomic(tx => tx.get('incident_contexts', Id.parse(id)));
        return `# Incident ${i.id}\n\nTask: ${i.taskId}\nAttempt: ${i.attemptId}\nPlan: ${i.planVersionId}\n\n## Observed operations\n\n${JSON.stringify(i.actualOperations, null, 2)}\n\n## Expectations\n\n${JSON.stringify(i.expectedOperations, null, 2)}\n\n## Findings\n\n${i.relevantErrorRecords.map(x => `- ${x}`).join('\n')}\n\n## Evidence references\n\n${i.observedExecutionFacts.join('\n')}\n\nAgent self report references (untrusted): ${i.agentSelfReport.join(', ')}\n\n## Recovery options\n\n${i.recoveryOptions.map(x => `- ${x}`).join('\n')}\n`;
    }
}
