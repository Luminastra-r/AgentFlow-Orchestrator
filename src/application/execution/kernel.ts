import type { z } from 'zod';
import { DomainEventSchema, Text } from '../../domain/models.js';
import type { TaskAttempt } from '../../domain/execution/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionStore, ExecutionTransaction } from '../../ports/execution-store.js';
import type { Runtime } from '../../ports/unit-of-work.js';
export class ExecutionKernel {
    constructor(readonly store: ExecutionStore, readonly runtime: Runtime) { }
    meta() { const now = this.runtime.now(); return { id: this.runtime.id(), rowVersion: 1, createdAt: now, updatedAt: now }; }
    command<T>(kind: string, key: string, input: unknown, schema: z.ZodType<T>, body: (tx: ExecutionTransaction) => T): T {
        Text.parse(key);
        const fingerprint = this.runtime.hash({ kind: `execution/${kind}`, input });
        return this.store.atomic(tx => {
            const old = tx.repositories.receipts.get(key);
            if (old) {
                ensure(old.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Command key reused with different input');
                return schema.parse(old.result);
            }
            const result = schema.parse(body(tx));
            tx.repositories.receipts.insert({ key, fingerprint, result });
            return result;
        });
    }
    once<T>(kind: string, key: string, input: unknown, schema: z.ZodType<T>, body: (tx: ExecutionTransaction) => T): {
        fresh: boolean;
        result: T;
    } {
        Text.parse(key);
        const fingerprint = this.runtime.hash({ kind: `execution/${kind}`, input });
        return this.store.atomic(tx => {
            const old = tx.repositories.receipts.get(key);
            if (old) {
                ensure(old.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Command key reused');
                return { fresh: false, result: schema.parse(old.result) };
            }
            const result = schema.parse(body(tx));
            tx.repositories.receipts.insert({ key, fingerprint, result });
            return { fresh: true, result };
        });
    }
    active(tx: ExecutionTransaction, attempt: TaskAttempt): boolean {
        const task = tx.repositories.tasks.get(attempt.taskId), plan = tx.repositories.plans.get(task.planId), run = tx.repositories.runs.get(task.runId);
        const head = tx.list('execution_heads').find(h => h.taskId === task.id);
        return plan.activeVersionId === attempt.planVersionId && run.state === 'ACTIVE' && run.epoch === attempt.runEpoch && head?.attemptId === attempt.id && head.generation === attempt.executionGeneration;
    }
    assertActive(tx: ExecutionTransaction, attempt: TaskAttempt): void { ensure(this.active(tx, attempt), 'STALE_EXECUTION', 'Attempt is not the current plan/generation'); }
    emit(tx: ExecutionTransaction, attempt: TaskAttempt, type: string, entityId: string, entityType: string, status: string, detail: string): void {
        const now = this.runtime.now();
        tx.repositories.events.append(DomainEventSchema.parse({ id: this.runtime.id(), eventType: type, aggregateType: 'task', aggregateId: attempt.taskId,
            projectId: attempt.projectId, runId: tx.repositories.tasks.get(attempt.taskId).runId, planVersionId: attempt.planVersionId, aggregateSequence: tx.repositories.events.nextSequence(attempt.taskId),
            payload: { kind: 'execution', entityId, entityType, status, detail }, occurredAt: now, recordedAt: now, idempotencyKey: `execution/${this.runtime.id()}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: attempt.id, causationId: null }));
    }
    /** Project-scoped execution events (planning work that has no Attempt yet).
     * They use the same append-only event store and never invent a Task. */
    emitProject(tx: ExecutionTransaction, projectId: string, type: string, entityId: string, entityType: string, status: string, detail: string): void {
        const now = this.runtime.now();
        tx.repositories.events.append(DomainEventSchema.parse({ id: this.runtime.id(), eventType: type, aggregateType: 'project', aggregateId: projectId,
            projectId, runId: null, planVersionId: null, aggregateSequence: tx.repositories.events.nextSequence(projectId),
            payload: { kind: 'execution', entityId, entityType, status, detail }, occurredAt: now, recordedAt: now, idempotencyKey: `execution/${this.runtime.id()}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: projectId, causationId: null }));
    }
}
