import { Id } from '../../domain/models.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';

/** Read-only projection of existing facts. It does not accept any work. */
export function tracePlan(kernel: ExecutionKernel, evidence: EvidenceService, planVersionId: string) {
  Id.parse(planVersionId);
  return kernel.store.atomic(tx => {
    const version = tx.repositories.versions.get(planVersionId);
    const plan = tx.repositories.plans.get(version.planId);
    const tasks = tx.repositories.tasks.list().filter(t => t.planVersionId === version.id);
    const milestones = tx.repositories.milestones.list().filter(m => m.planVersionId === version.id);
    const records = tx.list('evidence_records');
    const gates = tx.list('execution_gate_results');
    const heads = tx.list('execution_heads');
    const attempts = tx.list('task_attempts');
    const gaps: string[] = [];
    const requirements = version.snapshot.requirements.filter(r => !r.startsWith('delivery-contract-sha256:') && !r.startsWith('delivery-coverage-sha256:') && !r.startsWith('delivery-formal-policy-sha256:'));
    for (const requirement of requirements) if (!tasks.some(t => t.spec.requirementIds.includes(requirement))) gaps.push(`Requirement ${requirement} has no planned task`);
    const taskRows = tasks.map(t => {
      const linked = milestones.filter(m => m.spec.taskKeys.includes(t.spec.key));
      if (!linked.length) gaps.push(`Task ${t.spec.key} has no milestone`);
      if (!t.spec.requirementIds.some(id => requirements.includes(id))) gaps.push(`Task ${t.spec.key} has no current requirement`);
      if (!t.spec.executionContract?.requiredEvidenceTypes.length) gaps.push(`Task ${t.spec.key} has no evidence requirements`);
      for (const id of t.spec.requirementIds) if (!requirements.includes(id)) gaps.push(`Task ${t.spec.key} references unavailable requirement ${id}`);
      for (const e of records.filter(e => e.taskId === t.id && (e.projectId !== plan.projectId || e.planVersionId !== version.id))) gaps.push(`Evidence ${e.id} has mismatched task scope`);
      const head = heads.find(h => h.taskId === t.id);
      const attempt = head && attempts.find(a => a.id === head.attemptId);
      const own = records.filter(e => e.taskId === t.id && e.attemptId === attempt?.id && e.projectId === plan.projectId && e.planVersionId === version.id);
      for (const type of t.spec.executionContract?.requiredEvidenceTypes ?? []) if (!own.some(e => e.evidenceType === type && e.evidenceSource !== 'AGENT_SELF_REPORT' && evidence.inspect(e).valid)) gaps.push(`Task ${t.spec.key} lacks trusted evidence ${type}`);
      const checked = own.map(e => ({ id: e.id, type: e.evidenceType, source: e.evidenceSource, valid: e.verificationStatus === 'VERIFIED' && evidence.inspect(e).valid && e.evidenceSource !== 'AGENT_SELF_REPORT' }));
      const gate = gates.find(g => g.attemptId === attempt?.id && g.status === 'ACCEPTED' && g.acceptanceId === t.acceptanceId);
      const acceptance = t.acceptanceId ? tx.repositories.acceptances.get(t.acceptanceId) : null;
      const artifactIds = acceptance?.artifactEvidenceIds ?? [];
      const artifactsValid = artifactIds.length > 0 && artifactIds.every(id => checked.some(e => e.id === id && e.valid));
      // Blob integrity alone cannot prove that the underlying artifact remains
      // unchanged, so this is historical evidence, not current acceptance.
      return { taskId: t.id, taskKey: t.spec.key, requirementIds: t.spec.requirementIds, milestoneIds: linked.map(m => m.id), attemptId: attempt?.id ?? null, evidence: checked, acceptanceId: acceptance?.id ?? null,
        historicalGateAccepted: Boolean(attempt && gate && acceptance?.specHash === t.specHash), artifactEvidenceBlobsIntact: artifactsValid };
    });
    for (const m of milestones) {
      if (!m.spec.criteria.length) gaps.push(`Milestone ${m.spec.key} has no criteria`);
      for (const key of m.spec.taskKeys) if (!tasks.some(t => t.spec.key === key)) gaps.push(`Milestone ${m.spec.key} references missing task ${key}`);
    }
    return { projectId: plan.projectId, planVersionId: version.id, requirements: requirements.map(id => ({ id, taskIds: taskRows.filter(t => t.requirementIds.includes(id)).map(t => t.taskId) })), active: plan.activeVersionId === version.id, milestones: milestones.map(m => ({ id: m.id, key: m.spec.key, taskKeys: m.spec.taskKeys, criteria: m.spec.criteria })), tasks: taskRows, gaps };
  });
}
