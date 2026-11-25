import { ensure } from '../../domain/errors.js';
import type { TaskAttempt, Usage, GateResult } from '../../domain/execution/models.js';
import type { OperationAdapter } from '../../ports/operation-adapter.js';
import type { AttemptService } from './attempts.js';
import type { OperationService } from './operations.js';
import type { BudgetService } from './budget.js';
import type { EvidenceService } from './evidence.js';
import type { ExecutionGate } from './gate.js';
// Deterministic agent behavior driver. Every operation and artifact goes through
// the same application services and adapter port; there are no direct SQL writes.
export class FakeAgent {
    private get runtime() { return this.attempts.kernel.runtime; }
    constructor(readonly attempts: AttemptService, readonly operations: OperationService, readonly budget: BudgetService, readonly evidence: EvidenceService, readonly gate: ExecutionGate, readonly adapter: OperationAdapter) { }
    async begin(taskId: string, key: string): Promise<TaskAttempt> {
        let a = this.attempts.create(taskId, 'builder', `${key}/create`);
        a = this.attempts.start(a.id, this.adapter.id, this.runtime.id(), `${key}/start`);
        const op = this.operations.prepare({ attemptId: a.id, operationType: 'AGENT_DISPATCH', provider: this.adapter.provider, modelId: null, idempotencyKey: `${a.id}/agent`, payload: { attemptId: a.id }, paid: false, pricingSnapshotId: null }, `${key}/agent-op`);
        await this.operations.dispatch(op.id, { attemptId: a.id }, `${key}/agent-dispatch`);
        return this.attempts.acknowledge(a.id, `${key}/agent-ack`);
    }
    async execute(a: TaskAttempt, options: {
        model: boolean;
        pricingId?: string;
        estimate?: Usage;
        selfReportOnly?: boolean;
        failTest?: boolean;
    }, key: string): Promise<GateResult> {
        const task = this.attempts.kernel.store.atomic(tx => tx.repositories.tasks.get(a.taskId)), contract = task.spec.executionContract;
        ensure(contract, 'CONTRACT_REQUIRED', 'Execution contract required');
        if (options.selfReportOnly)
            return this.gate.submit(a.id, '全部完成。', `${key}/complete`);
        const recorder = this.evidence.recorder('RUNTIME_OBSERVATION', `${this.adapter.id}/artifact-runtime`), system = this.evidence.recorder('SYSTEM_VERIFICATION', 'fake-test-runner');
        const inputs = contract.inputManifest ?? Array.from({ length: contract.expectedOutputCount ?? 1 }, (_, i) => ({ id: `file-${i}`, contentHash: this.runtime.hash({ input: i }) }));
        const outputs: {
            inputId: string;
            evidenceId: string;
        }[] = [];
        for (const input of inputs) {
            const payload = { inputId: input.id, inputHash: input.contentHash }, op = this.operations.prepare({ attemptId: a.id, operationType: options.model ? 'MODEL_INVOCATION' : 'FILE_PROCESSING', provider: this.adapter.provider,
                modelId: options.model ? 'fake-model' : null, idempotencyKey: `${a.id}/${input.id}`, payload, paid: options.model, pricingSnapshotId: options.pricingId ?? null }, `${key}/${input.id}/prepare`);
            if (options.model) {
                const reservation = this.budget.reserve(op.id, options.estimate ?? { inputTokens: 100, outputTokens: 20, cachedTokens: 10 }, `${key}/${input.id}/reserve`);
                ensure(reservation.allowed, 'BUDGET_EXCEEDED', 'Fake dispatch prevented by budget');
            }
            await this.operations.dispatch(op.id, payload, `${key}/${input.id}/dispatch`);
            const e = recorder.record({ attemptId: a.id, operationId: op.id, evidenceType: 'FILE_ARTIFACT', content: { ...payload, output: `processed:${input.id}` } }, `${key}/${input.id}/artifact`);
            outputs.push({ inputId: input.id, evidenceId: e.id });
        }
        recorder.record({ attemptId: a.id, operationId: null, evidenceType: 'FILE_MANIFEST', content: { inputs, outputs, ...(contract.processingCounts ? { counts: contract.processingCounts } : {}) } }, `${key}/manifest`);
        const snapshotDigest = this.gate.snapshot(a.id);
        for (const checkId of task.spec.requiredChecks.length ? task.spec.requiredChecks : ['test'])
            system.record({ attemptId: a.id, operationId: null, evidenceType: 'TEST_REPORT', content: { checkId, passed: !options.failTest, snapshotDigest } }, `${key}/check/${checkId}`);
        recorder.record({ attemptId: a.id, operationId: null, evidenceType: 'AGENT_EXECUTION_LOG', content: { attemptId: a.id, quiescent: true } }, `${key}/quiescent`);
        return this.gate.submit(a.id, 'Fake execution completed; see runtime/provider evidence', `${key}/complete`);
    }
    async isolate(a: TaskAttempt, key: string): Promise<void> {
        const result = await this.adapter.cancel(a.id);
        ensure(result.isolated, 'ISOLATION_FAILED', 'Adapter cannot isolate execution');
        const e = this.evidence.recorder('RUNTIME_OBSERVATION', this.adapter.id).record({ attemptId: a.id, operationId: null, evidenceType: 'AGENT_EXECUTION_LOG', content: { attemptId: a.id, ...result } }, `${key}/evidence`);
        this.attempts.isolate(a.id, e.id, `${key}/isolate`);
    }
}
