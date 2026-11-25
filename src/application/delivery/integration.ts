import { z } from 'zod';
import { DomainEventSchema, Id, Utc } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { cleanTestEnv } from '../autonomy/checks.js';

const IncompleteIntegrationSchema = z.strictObject({
  id: Id, projectId: Id, planVersionId: Id, eventId: Id, checkedAt: Utc,
  status: z.literal('INCOMPLETE'), reasons: z.array(z.string()).min(1),
});

/**
 * Records the present inability to prove integration. This is deliberately not
 * a test runner or a positive acceptance path. The immutable command receipt
 * and event preserve the finding, including across idempotent retries.
 */
export function recordIncompleteIntegration(kernel: ExecutionKernel, planVersionId: string, key: string) {
  Id.parse(planVersionId);
  return kernel.command('delivery-integration-incomplete', key, { planVersionId }, IncompleteIntegrationSchema, tx => {
    const version = tx.repositories.versions.get(planVersionId);
    const plan = tx.repositories.plans.get(version.planId);
    ensure(plan.activeVersionId === version.id && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && kernel.runtime.hash(version.snapshot) === version.contentHash,
      'STALE_PLAN', 'Integration evaluation requires the active approved plan');
    const now = kernel.runtime.now(), id = kernel.runtime.id(), eventId = kernel.runtime.id();
    const reasons = ['No trusted artifact-to-integration-baseline manifest', 'No verified deterministic integration execution bound to that baseline'];
    const result = { id, projectId: plan.projectId, planVersionId, eventId, checkedAt: now, status: 'INCOMPLETE' as const, reasons };
    tx.repositories.events.append(DomainEventSchema.parse({
      id: eventId, eventType: 'delivery.integration_evaluated', aggregateType: 'project', aggregateId: plan.projectId,
      projectId: plan.projectId, runId: plan.runId, planVersionId, aggregateSequence: tx.repositories.events.nextSequence(plan.projectId),
      payload: { kind: 'execution', entityId: id, entityType: 'integration_evaluation', status: result.status, detail: reasons.join('; ') },
      occurredAt: now, recordedAt: now, idempotencyKey: `delivery/integration/${id}`, schemaVersion: 1,
      producerId: 'agentflow-core', correlationId: id, causationId: null,
    }));
    return result;
  });
}

/** Host-owned configuration, never assembled from Agent output. Commands must
 * be safe to repeat: concurrent requests may run before a receipt is committed. */
export interface IntegrationHostConfig {
  readonly projectId: string;
  readonly planVersionId: string;
  readonly root: string;
  readonly taskIds: readonly string[];
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

/** Executes one host-configured check and records its historical result. The
 * caller must supply isolated workspaces and repeat-safe commands; this API is
 * not an OS sandbox or a lock against concurrent workspace writes. */
export function evaluateIntegration(kernel: ExecutionKernel, evidence: EvidenceService, config: IntegrationHostConfig, key: string, authorize: (config: IntegrationHostConfig) => boolean = () => false) {
  const parsed = z.strictObject({ projectId: Id, planVersionId: Id, root: z.string().min(1), taskIds: z.array(Id).min(1),
    files: z.array(z.strictObject({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).min(1),
    executable: z.string().min(1), args: z.array(z.string()), timeoutMs: z.number().int().min(1).max(300000) }).parse(config);
  ensure(authorize(parsed), 'INTEGRATION_UNAUTHORIZED', 'Trusted host authorization is required');
  ensure(isAbsolute(parsed.root) && isAbsolute(parsed.executable), 'INTEGRATION_CONFIG', 'Host root and executable must be absolute');
  ensure(new Set(parsed.taskIds).size === parsed.taskIds.length && new Set(parsed.files.map(f => f.path)).size === parsed.files.length, 'INTEGRATION_CONFIG', 'Duplicate task or file');
  const root = realpathSync(parsed.root);
  const checkFiles = () => parsed.files.map(f => {
    ensure(!isAbsolute(f.path), 'INTEGRATION_PATH', 'File must be relative');
    const path = resolve(root, f.path), rel = relative(root, path);
    ensure(rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), 'INTEGRATION_PATH', 'File escapes root');
    ensure(realpathSync(path) === path, 'INTEGRATION_PATH', 'Symlinks are not accepted');
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    ensure(digest === f.sha256, 'INTEGRATION_BASELINE', 'Baseline hash mismatch');
    return { path: f.path, sha256: digest };
  });
  const checkTasks = () => kernel.store.atomic(tx => {
    const version = tx.repositories.versions.get(parsed.planVersionId), plan = tx.repositories.plans.get(version.planId);
    ensure(plan.projectId === parsed.projectId && plan.activeVersionId === version.id && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && kernel.runtime.hash(version.snapshot) === version.contentHash, 'STALE_PLAN', 'Active approved plan required');
    return parsed.taskIds.map(id => {
      const task = tx.repositories.tasks.get(id);
      ensure(task.projectId === parsed.projectId && task.planVersionId === version.id && task.status === 'COMPLETED' && task.acceptanceId, 'INTEGRATION_TASK', 'Current accepted task required');
      const acceptance = tx.repositories.acceptances.get(task.acceptanceId);
      const head = tx.list('execution_heads').find(h => h.taskId === id);
      const gate = tx.list('execution_gate_results').find(g => g.attemptId === head?.attemptId && g.acceptanceId === acceptance.id && g.status === 'ACCEPTED');
      ensure(head && gate && acceptance.specHash === task.specHash, 'INTEGRATION_TASK', 'Current gate proof required');
      const ops = tx.list('external_operations').filter(o => o.attemptId === head.attemptId);
      ensure(ops.every(o => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(o.status)) && tx.list('budget_reservations').filter(r => ops.some(o => o.id === r.operationId)).every(r => r.status === 'SETTLED'), 'INTEGRATION_UNKNOWN', 'Unresolved operation or cost');
      for (const artifactId of acceptance.artifactEvidenceIds) {
        const e = tx.get('evidence_records', artifactId), inspected = evidence.inspect(e);
        const source = z.object({ runtimeSource: z.object({ name: z.string(), observedHash: z.string(), source: z.literal('AUTHORIZED_FILE_READ') }) }).safeParse(inspected.content);
        ensure(e.attemptId === head.attemptId && e.taskId === task.id && e.projectId === parsed.projectId && e.planVersionId === version.id && e.evidenceSource !== 'AGENT_SELF_REPORT' && inspected.valid && source.success && parsed.files.some(f => f.path === source.data.runtimeSource.name && f.sha256 === source.data.runtimeSource.observedHash), 'INTEGRATION_ARTIFACT', 'Accepted artifact is not bound to baseline');
      }
      ensure(acceptance.artifactEvidenceIds.length > 0, 'INTEGRATION_ARTIFACT', 'Missing accepted artifact');
      return { taskId: id, attemptId: head.attemptId, acceptanceId: acceptance.id, snapshotDigest: acceptance.snapshotDigest };
    });
  });
  const beforeFiles = checkFiles(), beforeTasks = checkTasks();
  const baselineHash = kernel.runtime.hash({ files: beforeFiles, tasks: beforeTasks, executable: parsed.executable, args: parsed.args });
  const schema = z.strictObject({ id: Id, eventId: Id, projectId: Id, planVersionId: Id, checkedAt: Utc, baselineHash: z.string(), status: z.enum(['CHECKS_PASSED', 'REJECTED', 'UNKNOWN']), detail: z.string() });
  // A committed claim fences duplicate execution, including concurrent calls.
  // A crash after the claim is intentionally UNKNOWN and never retried here.
  const prior = kernel.store.atomic(tx => tx.repositories.receipts.get(key));
  if (prior) {
    ensure(prior.fingerprint === kernel.runtime.hash({kind:'execution/delivery-integration', input:{config:parsed, baselineHash}}), 'IDEMPOTENCY_CONFLICT', 'Check key reused with different input');
    return schema.parse(prior.result);
  }
  const claim = kernel.once('delivery-integration-claim', `${key}/claim`, {config: parsed, baselineHash}, z.object({claimed: z.literal(true)}), () => ({claimed: true as const}));
  ensure(claim.fresh, 'INTEGRATION_UNKNOWN', 'Check was already claimed; inspect the original execution before any retry');
  ensure(authorize(parsed), 'INTEGRATION_UNAUTHORIZED', 'Host authorization was revoked before execution');
  ensure(kernel.runtime.hash(checkTasks()) === kernel.runtime.hash(beforeTasks), 'INTEGRATION_STALE', 'Plan or task inputs changed before execution');
  let status: 'CHECKS_PASSED' | 'REJECTED' | 'UNKNOWN' = 'UNKNOWN', detail = '';
  try { execFileSync(parsed.executable, [...parsed.args], { cwd: root, timeout: parsed.timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, stdio: 'pipe', env: cleanTestEnv() }); status = 'CHECKS_PASSED'; detail = 'Command exited successfully'; }
  catch (error) {
    const failure = error as { status?: unknown; signal?: unknown };
    if (typeof failure.status === 'number' && failure.status !== 0 && !failure.signal) { status = 'REJECTED'; detail = 'Command exited unsuccessfully'; }
    else { status = 'UNKNOWN'; detail = 'Command could not be confirmed finished; inspect its process tree'; }
  }
  checkFiles();
  ensure(kernel.runtime.hash(checkTasks()) === kernel.runtime.hash(beforeTasks), 'INTEGRATION_STALE', 'Task inputs changed during check');
  return kernel.command('delivery-integration', key, { config: parsed, baselineHash }, schema, tx => {
    const version = tx.repositories.versions.get(parsed.planVersionId), plan = tx.repositories.plans.get(version.planId);
    ensure(plan.activeVersionId === version.id && version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash, 'STALE_PLAN', 'Plan changed before recording');
    for (const t of beforeTasks) { const task = tx.repositories.tasks.get(t.taskId); ensure(task.acceptanceId === t.acceptanceId && task.status === 'COMPLETED' && tx.list('execution_heads').some(h => h.taskId === t.taskId && h.attemptId === t.attemptId), 'INTEGRATION_STALE', 'Task changed before recording'); }
    checkFiles();
    const now = kernel.runtime.now(), id = kernel.runtime.id(), eventId = kernel.runtime.id();
    const result = { id, eventId, projectId: parsed.projectId, planVersionId: parsed.planVersionId, checkedAt: now, baselineHash, status, detail };
    tx.repositories.events.append(DomainEventSchema.parse({ id: eventId, eventType: 'delivery.integration_evaluated', aggregateType: 'project', aggregateId: parsed.projectId, projectId: parsed.projectId, runId: plan.runId, planVersionId: parsed.planVersionId, aggregateSequence: tx.repositories.events.nextSequence(parsed.projectId), payload: { kind: 'execution', entityId: id, entityType: 'integration_evaluation', status, detail }, occurredAt: now, recordedAt: now, idempotencyKey: `delivery/integration/${id}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: id, causationId: null }));
    return result;
  });
}
