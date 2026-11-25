import { z } from 'zod';
import { DomainEventSchema, Id, Utc } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionKernel } from '../execution/kernel.js';

const Result = z.strictObject({ id: Id, eventId: Id, projectId: Id, planVersionId: Id, targetId: Id, level: z.enum(['MILESTONE','PROJECT']), status: z.literal('INCOMPLETE'), reasons: z.array(z.string()).min(1), checkedAt: Utc });

/** Records a conservative gap assessment; it never changes Milestone or Task state.
 * Existing plan criteria are natural-language strings and cannot themselves prove
 * an independent integration or final delivery requirement. */
export function recordDeliveryGap(kernel: ExecutionKernel, planVersionId: string, level: 'MILESTONE' | 'PROJECT', targetId: string, key: string) {
  Id.parse(planVersionId); Id.parse(targetId); z.enum(['MILESTONE','PROJECT']).parse(level);
  return kernel.command('delivery-gap', key, {planVersionId, level, targetId}, Result, tx => {
    const version = tx.repositories.versions.get(planVersionId), plan = tx.repositories.plans.get(version.planId);
    ensure(plan.activeVersionId === version.id && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && kernel.runtime.hash(version.snapshot) === version.contentHash, 'STALE_PLAN', 'Active approved plan required');
    const reasons: string[] = [];
    if (level === 'MILESTONE') {
      const milestone = tx.repositories.milestones.get(targetId);
      ensure(milestone.planVersionId === version.id, 'WRONG_MILESTONE', 'Milestone is outside current plan');
      const tasks = tx.repositories.tasks.list().filter(t => t.planVersionId === version.id && milestone.spec.taskKeys.includes(t.spec.key));
      if (tasks.length !== milestone.spec.taskKeys.length || tasks.some(t => t.status !== 'COMPLETED' || !t.acceptanceId)) reasons.push('Required task acceptance missing');
      reasons.push('Formal current integration acceptance and independently verified milestone criteria are unavailable');
    } else {
      ensure(targetId === plan.projectId, 'WRONG_PROJECT', 'Project is outside current plan');
      reasons.push('Current milestone acceptances, final deliverables and final project checks are not independently verified');
    }
    const id = kernel.runtime.id(), eventId = kernel.runtime.id(), checkedAt = kernel.runtime.now();
    const result = {id, eventId, projectId:plan.projectId, planVersionId, targetId, level, status:'INCOMPLETE' as const, reasons, checkedAt};
    tx.repositories.events.append(DomainEventSchema.parse({id:eventId, eventType:level === 'MILESTONE' ? 'delivery.milestone_evaluated' : 'delivery.project_evaluated', aggregateType:'project', aggregateId:plan.projectId, projectId:plan.projectId, runId:plan.runId, planVersionId, aggregateSequence:tx.repositories.events.nextSequence(plan.projectId), payload:{kind:'execution',entityId:id,entityType:level.toLowerCase() + '_evaluation',status:'INCOMPLETE',detail:reasons.join('; ')}, occurredAt:checkedAt, recordedAt:checkedAt, idempotencyKey:`delivery/gap/${id}`, schemaVersion:1, producerId:'agentflow-core',correlationId:id,causationId:null}));
    return result;
  });
}
