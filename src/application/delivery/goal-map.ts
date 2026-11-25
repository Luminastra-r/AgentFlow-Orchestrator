import type { ExecutionStore } from '../../ports/execution-store.js';
import type { EvidenceService } from '../execution/evidence.js';

export type Fog = 'UNKNOWN' | 'DISCOVERED' | 'IN_PROGRESS' | 'BLOCKED' | 'EVIDENCE_PENDING' | 'VERIFIED' | 'STALE';

/** Read-only projection. A task is verified only when its current accepted gate,
 * execution head and artifact evidence can all be checked. */
export function goalMap(store: ExecutionStore, evidence: EvidenceService, planId: string) {
  return store.atomic(tx => {
    const plan = tx.repositories.plans.get(planId);
    if (!plan.activeVersionId) return { schemaVersion: 1 as const, projectId: plan.projectId, planId, planVersionId: null, goals: [], projectDelivery: 'UNKNOWN' as const, unknownWork: true };
    const version = tx.repositories.versions.get(plan.activeVersionId);
    const tasks = tx.repositories.tasks.list().filter(t => t.planVersionId === version.id && t.projectId === plan.projectId);
    const records = tx.list('evidence_records');
    const gates = tx.list('execution_gate_results');
    const heads = tx.list('execution_heads');
    const taskNodes = tasks.map(t => {
      const head = heads.find(h => h.taskId === t.id);
      const gate = gates.filter(g => g.taskId === t.id && g.status === 'ACCEPTED' && g.acceptanceId === t.acceptanceId).at(-1);
      const accepted = t.status === 'COMPLETED' && t.acceptanceId !== null;
      const linked = records.filter(e => e.taskId === t.id && e.planVersionId === version.id && e.projectId === plan.projectId);
      const valid = accepted && head && gate && gate.attemptId === head.attemptId && t.submission && t.submission.artifactEvidenceIds.length > 0 && t.submission.artifactEvidenceIds.every(id => {
        const e = linked.find(x => x.id === id && x.attemptId === head.attemptId && x.evidenceSource !== 'AGENT_SELF_REPORT');
        return !!e && evidence.inspect(e).valid;
      });
      let fog: Fog = 'DISCOVERED';
      if (accepted) fog = valid ? 'UNKNOWN' : 'STALE'; // Current workspace bytes have not been independently rechecked.
      else if (t.status === 'BLOCKED' || t.status === 'PAUSED' || t.status === 'FAILED' || t.status === 'CANCELLED') fog = 'BLOCKED';
      else if (t.status === 'REVIEW') fog = 'EVIDENCE_PENDING';
      else if (t.status === 'RUNNING' || t.status === 'DISPATCHING') fog = 'IN_PROGRESS';
      return { id: t.id, key: t.spec.key, fog, acceptanceId: t.acceptanceId, evidenceIds: linked.map(e => e.id), requirementIds: t.spec.requirementIds };
    });
    const milestones = tx.repositories.milestones.list().filter(m => m.planVersionId === version.id).map(m => ({ id: m.id, key: m.spec.key, taskIds: taskNodes.filter(t => m.spec.taskKeys.includes(t.key)).map(t => t.id), acceptance: 'UNKNOWN' as const }));
    const goals = version.snapshot.requirements.filter(requirement => !requirement.startsWith('delivery-contract-sha256:') && !requirement.startsWith('delivery-coverage-sha256:') && !requirement.startsWith('delivery-formal-policy-sha256:')).map(requirement => ({ requirement, fog: taskNodes.some(t => t.requirementIds.includes(requirement)) ? 'DISCOVERED' as const : 'UNKNOWN' as const, taskIds: taskNodes.filter(t => t.requirementIds.includes(requirement)).map(t => t.id) }));
    return { schemaVersion: 1 as const, projectId: plan.projectId, planId, planVersionId: version.id, goals, milestones, tasks: taskNodes, dependencies: version.snapshot.dependencies, projectDelivery: 'UNKNOWN' as const, unknownWork: goals.some(g => g.fog === 'UNKNOWN') };
  });
}

export function goalMapJson(map: ReturnType<typeof goalMap>): string {
  return JSON.stringify(map, null, 2);
}

export function goalMapText(map: ReturnType<typeof goalMap>): string {
  const lines = [`Project ${map.projectId}`, `Plan version: ${map.planVersionId ?? 'UNKNOWN'}`, `Project delivery: ${map.projectDelivery}`];
  for (const goal of map.goals) lines.push(`- ${goal.requirement}: ${goal.fog}`);
  return lines.join('\n');
}

