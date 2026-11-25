import { z } from 'zod';
import { Core } from '../core.js';
import { Id, Key, Text } from '../../domain/models.js';
import { TaskAttemptSchema, type TaskAttempt, type AttemptStatus } from '../../domain/execution/models.js';
import { assertAttemptTransition } from '../../domain/execution/state-machines.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionTransaction } from '../../ports/execution-store.js';
import type { ExecutionKernel } from './kernel.js';
import type { EvidenceService } from './evidence.js';
export class AttemptService {
    constructor(readonly kernel: ExecutionKernel, readonly evidence: EvidenceService) { }
    create(taskId: string, assignedRole: string, key: string): TaskAttempt {
        const input = { taskId: Id.parse(taskId), assignedRole: Key.parse(assignedRole) };
        return this.kernel.command('attempt-create', key, input, TaskAttemptSchema, tx => {
            const task = tx.repositories.tasks.get(taskId), plan = tx.repositories.plans.get(task.planId), run = tx.repositories.runs.get(task.runId);
            ensure(task.status === 'READY' && task.spec.executionContract && plan.activeVersionId === task.planVersionId && run.state === 'ACTIVE', 'TASK_NOT_EXECUTABLE', 'Current READY task with an execution contract required');
            const previous = tx.list('task_attempts').filter(a => a.taskId === taskId), head = tx.list('execution_heads').find(h => h.taskId === taskId);
            ensure(!head || ['FAILED', 'INTERRUPTED', 'CANCELLED', 'UNKNOWN'].includes(tx.get('task_attempts', head.attemptId).status), 'ATTEMPT_ALREADY_ACTIVE', 'Previous Attempt must be explicitly ended');
            const generation = (head?.generation ?? 0) + 1, attempt = TaskAttemptSchema.parse({ ...this.kernel.meta(), taskId, projectId: task.projectId, planVersionId: task.planVersionId, attemptNumber: previous.length + 1, executionGeneration: generation, runEpoch: run.epoch,
                assignedRole, agentAdapterId: null, agentSessionId: null, status: 'CREATED', startedAt: null, endedAt: null, failureReason: null, contractHash: this.kernel.runtime.hash(task.spec.executionContract) });
            tx.insert('task_attempts', attempt);
            if (head)
                tx.replace('execution_heads', { ...head, attemptId: attempt.id, generation, rowVersion: head.rowVersion + 1, updatedAt: this.kernel.runtime.now() }, head.rowVersion);
            else
                tx.insert('execution_heads', { ...this.kernel.meta(), taskId, attemptId: attempt.id, generation });
            this.kernel.emit(tx, attempt, 'attempt.created', attempt.id, 'attempt', attempt.status, 'Business execution attempt created');
            return attempt;
        });
    }
    moveIn(tx: ExecutionTransaction, a: TaskAttempt, status: AttemptStatus, reason: string | null = null): TaskAttempt {
        assertAttemptTransition(a.status, status);
        const next = { ...a, status, startedAt: a.startedAt ?? (['DISPATCHING', 'RUNNING'].includes(status) ? this.kernel.runtime.now() : null), endedAt: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(status) ? this.kernel.runtime.now() : null,
            failureReason: reason, rowVersion: a.rowVersion + 1, updatedAt: this.kernel.runtime.now() };
        tx.replace('task_attempts', next, a.rowVersion);
        this.kernel.emit(tx, a, `attempt.${status.toLowerCase()}`, a.id, 'attempt', status, reason ?? status);
        return next;
    }
    start(id: string, adapterId: string, sessionId: string, key: string): TaskAttempt {
        const input = { id: Id.parse(id), adapterId: Text.parse(adapterId), sessionId: Text.parse(sessionId) };
        return this.kernel.command('attempt-start', key, input, TaskAttemptSchema, tx => {
            let a = tx.get('task_attempts', id);
            this.kernel.assertActive(tx, a);
            a = this.moveIn(tx, a, 'PREPARING');
            a = this.moveIn(tx, a, 'DISPATCHING');
            const next = { ...a, agentAdapterId: adapterId, agentSessionId: sessionId, rowVersion: a.rowVersion + 1, updatedAt: this.kernel.runtime.now() };
            tx.replace('task_attempts', next, a.rowVersion);
            const task = tx.repositories.tasks.get(a.taskId);
            new Core(tx.application, this.kernel.runtime).transition(task.id, task.rowVersion, 'DISPATCHING', 'Persistent execution attempt prepared', {
                execution: { attemptId: a.id, epoch: a.runEpoch, leaseExpiresAt: new Date(Date.parse(this.kernel.runtime.now()) + 3600000).toISOString(), reservationId: this.kernel.runtime.id(), resourceLockId: this.kernel.runtime.id() }
            }, `${key}/task`);
            return next;
        });
    }
    acknowledge(id: string, key: string): TaskAttempt {
        return this.kernel.command('attempt-ack', key, { id: Id.parse(id) }, TaskAttemptSchema, tx => {
            const a = tx.get('task_attempts', id);
            this.kernel.assertActive(tx, a);
            ensure(tx.list('external_operations').some(o => o.attemptId === id && o.operationType === 'AGENT_DISPATCH' && o.status === 'SUCCEEDED'), 'ACK_REQUIRED', 'Successful agent dispatch operation required');
            const next = this.moveIn(tx, a, 'RUNNING'), task = tx.repositories.tasks.get(a.taskId);
            new Core(tx.application, this.kernel.runtime).transition(task.id, task.rowVersion, 'RUNNING', 'Adapter accepted execution', { acceptedAttemptId: a.id }, `${key}/task`);
            return next;
        });
    }
    /** Trusted recovery convergence: an UNKNOWN Attempt whose writer process is
     * proven gone is closed as FAILED so a new generation can start. It never
     * fabricates success and never touches costs. */
    failForRecovery(id: string, reason: string, key: string): TaskAttempt {
        return this.kernel.command('attempt-recovery-failed', key, { id: Id.parse(id), reason: Text.parse(reason) }, TaskAttemptSchema, tx => {
            const a = tx.get('task_attempts', id);
            this.kernel.assertActive(tx, a);
            ensure(['UNKNOWN', 'DISPATCHING', 'RUNNING'].includes(a.status), 'ATTEMPT_NOT_RECOVERABLE', 'Attempt is not in an uncertain execution state');
            return this.moveIn(tx, a, 'FAILED', reason);
        });
    }
    isolate(id: string, isolationEvidenceId: string, key: string): TaskAttempt {
        return this.kernel.command('attempt-isolate', key, { id: Id.parse(id), isolationEvidenceId: Id.parse(isolationEvidenceId) }, TaskAttemptSchema, tx => {
            const a = tx.get('task_attempts', id), e = tx.get('evidence_records', isolationEvidenceId), checked = this.evidence.inspect(e);
            this.evidence.assertOwnership(tx, e);
            ensure(e.attemptId === a.id && e.evidenceType === 'AGENT_EXECUTION_LOG' && ['RUNTIME_OBSERVATION', 'SYSTEM_VERIFICATION'].includes(e.evidenceSource) && checked.valid, 'ISOLATION_REQUIRED', 'Trusted execution isolation evidence required');
            const body = z.object({ attemptId: Id, isolated: z.literal(true) }).parse(checked.content);
            ensure(body.attemptId === a.id, 'ISOLATION_REQUIRED', 'Wrong isolated execution');
            const next = this.moveIn(tx, a, 'INTERRUPTED', 'Execution isolated; late results are historical only');
            if (this.kernel.active(tx, a)) {
                const task = tx.repositories.tasks.get(a.taskId);
                if (!['COMPLETED', 'CANCELLED'].includes(task.status))
                    new Core(tx.application, this.kernel.runtime).transition(task.id, task.rowVersion, 'PAUSED', 'Execution isolated for recovery', { quiescent: true }, `${key}/task`);
            }
            return next;
        });
    }
    get(id: string) { return this.kernel.store.atomic(tx => tx.get('task_attempts', Id.parse(id))); }
    list(taskId?: string) { return this.kernel.store.atomic(tx => tx.list('task_attempts').filter(a => !taskId || a.taskId === taskId)); }
}
