import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Id, Text, type Task } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { Core } from '../core.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { AttemptService } from '../execution/attempts.js';
import type { OperationService } from '../execution/operations.js';
import type { AgentOrchestrator } from './orchestrator.js';
import type { GitWorktreeService } from '../workspace/worktrees.js';
import { parseAgentWriterOwner } from './writer-fence.js';
import { WorkspaceFence, workspaceIdentity } from '../../infrastructure/persistence/sqlite/workspace-fence.js';

/** An operator-approved, narrowly-scoped recovery class. Its presence is the
 * prior authorization required before any local state is converged. */
export const LocalPatchRecoveryPolicySchema = z.strictObject({
  enabled: z.literal(true),
  approvedBy: Text,
  scope: z.literal('APPROVED_LOCAL_PATCH_RECOVERY').default('APPROVED_LOCAL_PATCH_RECOVERY'),
  maxRecoveriesPerTask: z.number().int().min(1).max(5).default(2),
});
export type LocalPatchRecoveryPolicy = z.infer<typeof LocalPatchRecoveryPolicySchema>;

export interface RecoveryFacts {
  readonly taskKey: string;
  readonly attemptId: string;
  readonly executionGeneration: number;
  readonly operationIds: readonly string[];
  readonly sessionId: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly head: string;
  readonly changedPaths: readonly { path: string; sha256: string; bytes: number }[];
  readonly recoveryCount: number;
}
export interface RecoveryDeps {
  readonly core: Core;
  readonly kernel: ExecutionKernel;
  readonly evidence: EvidenceService;
  readonly attempts: AttemptService;
  readonly agents: AgentOrchestrator;
  readonly worktrees: GitWorktreeService;
  readonly operations: OperationService;
  readonly projectId: string;
  readonly planId: string;
  readonly policy: LocalPatchRecoveryPolicy;
  /** Independent process liveness: it must prove the old writer is gone. */
  readonly processCheck: (pid: number, startedAt: string | null) => Promise<'ALIVE' | 'EXITED' | 'UNKNOWN'>;
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function gitTry(repository: string, args: readonly string[]): string | null {
  try { return git(repository, args); } catch { return null; }
}
function statusPaths(output: string): { path: string; code: string }[] {
  return output.split(/\r?\n/).filter(Boolean).map(line => {
    const code = line.slice(0, 2);
    const body = line.slice(2).trim();
    const arrow = body.indexOf(' -> ');
    return { path: normalize(arrow >= 0 ? body.slice(arrow + 4) : body).replace(/\\/g, '/'), code };
  }).filter(item => item.path.length > 0);
}
function safeRelative(path: string): boolean {
  return !isAbsolute(path) && !/^[A-Za-z]:/.test(path) && !path.split('/').includes('..') && path !== '.';
}
function overlaps(a: string, b: string): boolean {
  const probe = relative(a, b);
  return probe === '' || (probe !== '..' && !probe.startsWith('..' + sep) && !isAbsolute(probe));
}

/** Converges only objectively provable local patch recovery. Every uncertain
 * fact stops recovery and leaves the Task blocked for a human decision. */
export class EvidenceBasedRecoveryService {
  private lastRefusal: string | null = null;
  constructor(private readonly deps: RecoveryDeps) {
    LocalPatchRecoveryPolicySchema.parse(deps.policy);
    Id.parse(deps.projectId); Id.parse(deps.planId);
  }
  get refusal(): string | null { return this.lastRefusal; }
  async scan(): Promise<number> {
    this.lastRefusal = null;
    const version = this.activeVersion();
    if (!version) { this.lastRefusal = 'INACTIVE_PLAN'; return 0; }
    const tasks = this.deps.core.tasks(version.id);
    let recovered = 0;
    for (const task of tasks) {
      if (!['DISPATCHING', 'RUNNING', 'REVIEW', 'BLOCKED', 'FAILED'].includes(task.status)) continue;
      try { if (await this.recover(task)) recovered++; }
      catch (error) { this.lastRefusal = `${task.spec.key}: ${error instanceof Error ? error.message.slice(0, 300) : 'RECOVERY_ERROR'}`; }
    }
    return recovered;
  }
  private activeVersion() {
    try {
      const plan = this.deps.core.getPlan(this.deps.planId);
      ensure(plan.projectId === this.deps.projectId && plan.activeVersionId, 'INACTIVE_PLAN', 'Active plan required');
      const version = this.deps.core.getVersion(plan.activeVersionId);
      ensure(version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && this.deps.kernel.runtime.hash(version.snapshot) === version.contentHash, 'INACTIVE_PLAN', 'Approved current plan required');
      const run = this.deps.core.getRun(plan.runId);
      ensure(run.state === 'ACTIVE', 'INACTIVE_PLAN', 'Active run required');
      return version;
    } catch { return null; }
  }
  private async recover(task: Task): Promise<boolean> {
    const head = this.deps.kernel.store.atomic(tx => tx.list('execution_heads').find(item => item.taskId === task.id));
    if (!head) return this.refuse(task, 'NO_ATTEMPT');
    const attempt = this.deps.attempts.get(head.attemptId);
    // A stale Duplicate DISPATCHING/RUNNING row is recoverable only after the
    // Session, process and Operation facts below independently prove quiescence.
    if (!['UNKNOWN', 'FAILED', 'DISPATCHING', 'RUNNING'].includes(attempt.status)) return this.refuse(task, `ATTEMPT_${attempt.status}`);
    const operations = this.deps.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === attempt.id));
    const unknown = operations.filter(operation => operation.operationType === 'AGENT_DISPATCH' && operation.status === 'UNKNOWN');
    if (!unknown.length) return this.refuse(task, 'NO_UNKNOWN_AGENT_DISPATCH');
    if (operations.some(operation => ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'RECONCILING', 'MANUAL_REVIEW'].includes(operation.status))) return this.refuse(task, 'UNSETTLED_OPERATION');
    const dispatch = this.deps.agents.store.atomic(tx => unknown.map(operation => tx.agentList('agent_dispatches').find(item => item.binding.operationId === operation.id)).find(Boolean));
    if (!dispatch) return this.refuse(task, 'DISPATCH_RECORD_MISSING');
    const session = this.deps.agents.store.atomic(tx => tx.agentGet('agent_sessions', dispatch.sessionId));
    if (!session || session.status !== 'CLOSED' || session.projectId !== this.deps.projectId) return this.refuse(task, 'SESSION_NOT_CLOSED');
    if (this.deps.agents.store.atomic(tx => tx.agentList('agent_sessions').some(item => item.projectId === this.deps.projectId && item.workspaceAlias === session.workspaceAlias && item.status !== 'CLOSED'))) return this.refuse(task, 'ANOTHER_SESSION_OPEN');
    const binding = this.deps.worktrees.bindingFor(attempt.id);
    if (!binding || binding.taskId !== task.id || !existsSync(binding.worktreePath)) return this.refuse(task, 'WORKTREE_BINDING_UNKNOWN');
    if (this.foreignWriterHeld(binding.worktreePath, attempt.id)) return this.refuse(task, 'FOREIGN_WRITER_HOLD');
    if (!(await this.processesGone(attempt.id))) return this.refuse(task, 'WRITER_PROCESS_NOT_PROVEN_EXITED');
    if (gitTry(binding.worktreePath, ['rev-parse', 'HEAD']) !== binding.baseCommit) return this.refuse(task, 'WORKTREE_BASE_CHANGED');
    if (gitTry(binding.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']) !== binding.branch) return this.refuse(task, 'WORKTREE_BRANCH_CHANGED');
    const changed = statusPaths(git(binding.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']));
    if (!changed.length) return this.refuse(task, 'NO_LOCAL_CHANGES');
    const approved = new Set(task.spec.expectedOutputs.map(path => normalize(path).replace(/\\/g, '/')));
    const files: { path: string; sha256: string; bytes: number }[] = [];
    for (const item of changed) {
      if (!safeRelative(item.path) || !approved.has(item.path)) return this.refuse(task, `PATH_OUT_OF_SCOPE:${item.path}`);
      if (item.code.includes('D') || item.code.includes('R')) return this.refuse(task, `UNSUPPORTED_CHANGE:${item.code}`);
      const absolute = join(binding.worktreePath, item.path);
      if (!existsSync(absolute)) return this.refuse(task, `CHANGED_FILE_MISSING:${item.path}`);
      const bytes = readFileSync(absolute);
      files.push({ path: item.path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength });
    }
    const prior = this.recoveryCount(task.id);
    if (prior >= this.deps.policy.maxRecoveriesPerTask) return this.refuse(task, 'RECOVERY_LIMIT');
    const facts: RecoveryFacts = {
      taskKey: task.spec.key, attemptId: attempt.id, executionGeneration: attempt.executionGeneration,
      operationIds: unknown.map(operation => operation.id), sessionId: session.id,
      worktreePath: binding.worktreePath, baseCommit: binding.baseCommit, head: git(binding.worktreePath, ['rev-parse', 'HEAD']),
      changedPaths: files, recoveryCount: prior + 1,
    };
    const operation = unknown[unknown.length - 1]!;
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'evidence-based-recovery').record({
      attemptId: attempt.id, operationId: operation.id, evidenceType: 'AUTOMATIC_RECOVERY_DECISION',
      content: {
        operationId: operation.id, provider: operation.provider, requestFingerprint: operation.requestFingerprint,
        outcome: 'CONFIRMED_FAILED', policy: { approvedBy: this.deps.policy.approvedBy, scope: this.deps.policy.scope }, facts,
        note: 'The prompt outcome remains UNKNOWN; only the proven local patch and a terminated writer are used',
      },
    }, `auto/recovery/${attempt.id}/${operation.id}`);
    this.deps.operations.resolveAutomatic(operation.id, evidence.id, `auto/recovery/${attempt.id}/${operation.id}/resolve`);
    if (['UNKNOWN', 'DISPATCHING', 'RUNNING'].includes(this.deps.attempts.get(attempt.id).status))
      this.deps.attempts.failForRecovery(attempt.id, 'Writer process proven gone; UNKNOWN prompt is not resent', `auto/recovery/${attempt.id}/attempt`);
    this.releaseWriterRows(task, attempt.id, binding.worktreePath);
    this.reopen(task);
    return true;
  }
  private refuse(task: Task, reason: string): false {
    if (!this.lastRefusal) this.lastRefusal = `${task.spec.key}: ${reason}`;
    return false;
  }
  private processesGone(attemptId: string): Promise<boolean> {
    const receipts = this.deps.kernel.store.atomic(tx => tx.list('evidence_records')
      .filter(record => record.attemptId === attemptId && record.evidenceType === 'AGENT_PROCESS_RECEIPT')
      .map(record => this.deps.evidence.inspect(record))
      .filter(checked => checked.valid)
      .map(checked => z.object({ pid: z.number().int().positive(), startedAt: Text.nullable().optional() }).safeParse(checked.content))
      .filter(parsed => parsed.success)
      .map(parsed => parsed.data));
    if (!receipts.length) return Promise.resolve(false);
    return (async () => {
      for (const receipt of receipts) {
        const state = await this.deps.processCheck(receipt.pid, receipt.startedAt ?? null);
        if (state !== 'EXITED') return false;
      }
      return true;
    })();
  }
  /** Any active hold that is not this exact Attempt is a writer we cannot rule
   * out; an unknown owner is treated the same way. */
  private foreignWriterHeld(path: string, attemptId: string): boolean {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    if (!db) return true;
    const identity = workspaceIdentity(path);
    const rows = db.prepare("SELECT identity,owner FROM workspace_fences WHERE state <> 'RELEASED'").all() as { identity: string; owner: string }[];
    return rows.some(row => {
      if (!overlaps(String(row.identity), identity)) return false;
      const parsed = parseAgentWriterOwner(String(row.owner));
      return !parsed || parsed.attemptId !== attemptId;
    });
  }
  private releaseWriterRows(task: Task, attemptId: string, path: string): void {
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    ensure(db, 'RECOVERY_FENCE', 'Durable fence database required');
    const identity = workspaceIdentity(path);
    const fence = new WorkspaceFence(db);
    const rows = db.prepare("SELECT identity,owner,generation,state FROM workspace_fences WHERE state IN ('HELD','QUARANTINED')").all() as { identity: string; owner: string; generation: number; state: string }[];
    for (const row of rows) {
      if (String(row.identity) !== identity) continue;
      const owner = parseAgentWriterOwner(String(row.owner));
      ensure(owner && owner.attemptId === attemptId && owner.taskId === task.id, 'RECOVERY_FENCE', 'A foreign writer holds this workspace');
      const outcome = fence.tryRelease({ identity: String(row.identity), owner: String(row.owner), generation: Number(row.generation) });
      ensure(outcome === 'RELEASED' || outcome === 'ALREADY_RELEASED', 'RECOVERY_FENCE', `Writer fence was not released: ${outcome}`);
    }
  }
  private recoveryCount(taskId: string): number {
    return this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.taskId === taskId && record.evidenceType === 'AUTOMATIC_RECOVERY_DECISION').length);
  }
  private reopen(task: Task): void {
    let current = this.deps.core.getTask(task.id);
    if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(current.status))
      this.deps.core.transition(current.id, current.rowVersion, 'BLOCKED', 'Recovered from an unknown writer; quiescent before a new Attempt', { quiescent: true }, `auto/recovery/${task.id}/${current.rowVersion}/block`);
    current = this.deps.core.getTask(task.id);
    if (!['BLOCKED', 'FAILED'].includes(current.status)) throw Object.assign(new Error(`Task is ${current.status}`), { code: 'RECOVERY_TASK_STATE' });
    this.deps.core.transition(current.id, current.rowVersion, 'READY', 'Evidence-based local patch recovery: preserved real changes and authorized one new Attempt', { quiescent: true, blockResolved: true, retryAuthorized: true }, `auto/recovery/${task.id}/${current.rowVersion}/ready`);
  }
}
