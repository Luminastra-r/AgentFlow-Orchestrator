import { z } from 'zod';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { Key, Text, type Task } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { TaskAttempt } from '../../domain/execution/models.js';
import type { WorkspaceAccess } from '../../ports/agent-adapter.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { AgentOrchestrator } from '../agents/orchestrator.js';
import { preflightWorkspace, assessParallel, type WorkspaceIsolationContract } from './isolation.js';
import { workspaceIdentity } from '../../infrastructure/persistence/sqlite/workspace-fence.js';

export const WorktreeConfigSchema = z.strictObject({
  repositoryRoot: Text,
  root: Text,
  baseCommit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
  branchPrefix: Key.default('agentflow-task'),
  aliasPrefix: Key.default('wt'),
  expectedPathsByTask: z.record(Key, z.array(Text).min(1)).optional(),
});
export type WorktreeConfig = z.infer<typeof WorktreeConfigSchema>;

const BindingSchema = z.strictObject({
  taskId: z.string(), taskKey: Key, attemptId: z.string(), projectId: z.string(), planVersionId: z.string(),
  alias: Key, worktreePath: Text, branch: Text, baseCommit: Text, repositoryRoot: Text, repositoryIdentity: Text,
  workspaceId: Key, executionOwner: Text, buildOutputScope: Text, dependencyCacheScope: Text, integrationTargetReference: Text,
  protectedPaths: z.array(Text), sharedResources: z.array(Text), pendingDependencies: z.array(Text),
  expectedModifiedPaths: z.array(Text), bindingEvidenceId: z.string(),
});
export type WorktreeBinding = z.infer<typeof BindingSchema>;
const ResultSchema = z.strictObject({
  taskKey: Key, attemptId: z.string(), acceptanceId: z.string(), commit: Text, tree: Text, parent: Text,
  branch: Text, baseCommit: Text, files: z.array(z.strictObject({ path: Text, sha256: z.string().regex(/^[a-f0-9]{64}$/) })),
  bindingEvidenceId: z.string(), resultEvidenceId: z.string(),
});
export type WorktreeResult = z.infer<typeof ResultSchema>;

function git(repository: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function gitTry(repository: string, args: readonly string[]): string | null {
  try { return git(repository, args); } catch { return null; }
}
function statusPaths(output: string): string[] {
  // The shared git helper trims the whole output, which can remove the leading
  // space of the first porcelain line. Strip the status field by its shape.
  return output.split(/\r?\n/).filter(Boolean).map(line => {
    const body = line.replace(/^\s*[A-Z?!]{1,2}\s+/, '').trim();
    const arrow = body.indexOf(' -> ');
    return normalize(arrow >= 0 ? body.slice(arrow + 4) : body).replace(/\\/g, '/');
  }).filter(Boolean);
}
function safeRelative(path: string): boolean {
  return !isAbsolute(path) && !/^[A-Za-z]:/.test(path) && !path.split('/').includes('..') && path !== '.';
}

/** Real Git worktree provisioning for one Task Attempt. The worktree isolates
 * files and branch history; it is coordination, not an OS sandbox and cannot
 * exclude a manual writer outside AgentFlow. */
export class GitWorktreeService {
  private readonly bindings = new Map<string, WorktreeBinding>();
  private readonly results = new Map<string, WorktreeResult>();
  private readonly repositoryRoot: string;
  private readonly root: string;
  private readonly repositoryIdentity: string;
  constructor(
    private readonly deps: { readonly kernel: ExecutionKernel; readonly evidence: EvidenceService; readonly workspaces: WorkspaceAccess; readonly agents?: AgentOrchestrator },
    private readonly config: WorktreeConfig,
    private readonly projectId: string,
  ) {
    WorktreeConfigSchema.parse(config);
    ensure(isAbsolute(config.repositoryRoot) && isAbsolute(config.root), 'WORKTREE_CONFIG', 'Repository and worktree roots must be absolute');
    this.repositoryRoot = realpathSync(config.repositoryRoot);
    mkdirSync(config.root, { recursive: true });
    ensure(realpathSync(config.root) === resolve(config.root), 'WORKTREE_CONFIG', 'Worktree root must be canonical');
    this.root = resolve(config.root);
    const top = gitTry(this.repositoryRoot, ['rev-parse', '--show-toplevel']);
    ensure(top && realpathSync(top) === this.repositoryRoot, 'WORKTREE_REPOSITORY', 'Configured repository root is not the canonical Git worktree root');
    const type = gitTry(this.repositoryRoot, ['cat-file', '-t', config.baseCommit]);
    ensure(type === 'commit', 'WORKTREE_BASE', 'Approved base commit does not exist in the repository');
    const common = git(this.repositoryRoot, ['rev-parse', '--git-common-dir']);
    this.repositoryIdentity = realpathSync(isAbsolute(common) ? common : resolve(this.repositoryRoot, common));
  }
  get repositoryPath(): string { return this.repositoryRoot; }
  get worktreeRoot(): string { return this.root; }
  get baseCommit(): string { return this.config.baseCommit; }
  aliasFor(task: Task): string {
    const raw = `${this.config.aliasPrefix}-${task.spec.key}`;
    if (raw.length <= 100 && Key.safeParse(raw).success) return raw;
    return `wt-${this.deps.kernel.runtime.hash(raw).slice(0, 12)}`;
  }
  pathFor(task: Task): string { return join(this.root, task.spec.key); }
  /** Branch history is bound to one PlanVersion. A new version never reuses an
   * old Task branch, so a released Worktree can be re-allocated at the same path
   * without rewriting old integration history. Retries inside one version keep
   * the same branch because only an accepted result ever commits. */
  branchFor(task: Task, attempt: TaskAttempt): string { return `${this.config.branchPrefix}/${task.spec.key}/v${attempt.planVersionId.slice(0, 8)}`; }
  expectedPaths(task: Task): readonly string[] {
    return this.config.expectedPathsByTask?.[task.spec.key] ?? task.spec.expectedOutputs;
  }
  /** Planned contract used for a concurrency decision before any attempt exists. */
  assessmentContract(task: Task, baseCommit: string): WorkspaceIsolationContract {
    return {
      projectId: this.projectId, taskId: 'assessment', attemptId: 'assessment', workspaceId: this.aliasFor(task),
      repositoryIdentity: this.repositoryIdentity, repositoryRoot: this.pathFor(task), baseCommit,
      branchReference: `${this.config.branchPrefix}/${task.spec.key}`, worktreePath: this.pathFor(task),
      expectedModifiedPaths: this.expectedPaths(task), protectedPaths: [], executionOwner: 'assessment',
      buildOutputScope: join(this.pathFor(task), '.agentflow-build'), dependencyCacheScope: join(this.pathFor(task), '.agentflow-cache'),
      integrationTargetReference: `${this.config.branchPrefix}/integration`, sharedResources: [], pendingDependencies: [],
    };
  }
  assess(a: WorkspaceIsolationContract, b: WorkspaceIsolationContract) { return assessParallel(a, b); }

  provision(task: Task, attempt: TaskAttempt, baseCommit: string): WorktreeBinding {
    const existing = this.bindingFor(attempt.id);
    if (existing) { this.ensureAlias(task, existing.worktreePath); this.verifyExisting(existing); return existing; }
    const path = this.pathFor(task), branch = this.branchFor(task, attempt);
    ensure(safeRelative(relative(this.root, path).replace(/\\/g, '/')), 'WORKTREE_PATH', 'Worktree must be inside the configured root');
    const resumeSettled = existsSync(path) ? this.canResumeSettledWorktree(task, path) : false;
    if (existsSync(path)) this.attachExisting(path, branch, baseCommit, resumeSettled);
    else {
      // A registration whose directory disappeared (moved data root, interrupted
      // run) blocks `worktree add` with "missing but already registered". Prune
      // only drops such stale metadata; it never touches an existing directory.
      git(this.repositoryRoot, ['worktree', 'prune']);
      const existingBranch = gitTry(this.repositoryRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]);
      if (existingBranch) git(this.repositoryRoot, ['worktree', 'add', path, branch]);
      else git(this.repositoryRoot, ['worktree', 'add', '-b', branch, path, baseCommit]);
    }
    git(this.repositoryRoot, ['worktree', 'prune']);
    this.ensureAlias(task, path);
    const expected = [...this.expectedPaths(task)];
    const contract: WorkspaceIsolationContract = {
      projectId: this.projectId, taskId: task.id, attemptId: attempt.id, workspaceId: this.aliasFor(task),
      repositoryIdentity: this.repositoryIdentity, repositoryRoot: path, baseCommit, branchReference: branch,
      worktreePath: path, expectedModifiedPaths: expected, protectedPaths: [], executionOwner: `attempt/${attempt.id}`,
      buildOutputScope: join(path, '.agentflow-build'), dependencyCacheScope: join(path, '.agentflow-cache'),
      integrationTargetReference: `${this.config.branchPrefix}/integration`, sharedResources: [], pendingDependencies: [],
      ...(resumeSettled ? { allowUncommitted: true } : {}),
    };
    const preflight = preflightWorkspace(contract, this.root);
    ensure(preflight.status === 'READY', 'WORKTREE_PREFLIGHT', `${preflight.status}: ${preflight.reasons.join('; ')}`);
    const content = {
      taskId: task.id, taskKey: task.spec.key, attemptId: attempt.id, projectId: task.projectId, planVersionId: task.planVersionId,
      alias: this.aliasFor(task), worktreePath: path, branch, baseCommit, repositoryRoot: path, repositoryIdentity: this.repositoryIdentity,
      workspaceId: this.aliasFor(task), executionOwner: `attempt/${attempt.id}`, buildOutputScope: contract.buildOutputScope!,
      dependencyCacheScope: contract.dependencyCacheScope!, integrationTargetReference: contract.integrationTargetReference,
      protectedPaths: [], sharedResources: [], pendingDependencies: [], expectedModifiedPaths: expected,
    };
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-worktree-provisioner').record({
      attemptId: attempt.id, operationId: null, evidenceType: 'WORKTREE_BINDING', content,
    }, `auto/worktree/${attempt.id}/binding`);
    this.deps.evidence.verify(evidence.id);
    const binding = BindingSchema.parse({ ...content, bindingEvidenceId: evidence.id, expectedModifiedPaths: expected });
    this.bindings.set(attempt.id, binding); return binding;
  }
  private ensureAlias(task: Task, path: string): void {
    const alias = this.aliasFor(task), w = this.deps.workspaces as WorkspaceAccess & { register?: (alias: string, root: string, projectIds: readonly string[]) => void };
    const current = (() => { try { return w.authorize(this.projectId, alias); } catch { return null; } })();
    if (current) { ensure(realpathSync(current) === realpathSync(path), 'WORKTREE_ALIAS', 'Workspace alias already points elsewhere'); return; }
    ensure(typeof w.register === 'function', 'WORKTREE_ALIAS', 'Workspace host cannot register a task worktree alias');
    w.register(alias, path, [this.projectId]);
  }
  private verifyExisting(binding: WorktreeBinding): void {
    ensure(existsSync(binding.worktreePath), 'WORKTREE_MISSING', 'Recorded worktree no longer exists');
    const top = gitTry(binding.worktreePath, ['rev-parse', '--show-toplevel']);
    ensure(top !== null && realpathSync(top) === realpathSync(binding.worktreePath), 'WORKTREE_IDENTITY', 'Recorded worktree identity changed');
    const branch = gitTry(binding.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    ensure(branch === binding.branch, 'WORKTREE_BRANCH', 'Recorded worktree branch changed');
    ensure(git(binding.worktreePath, ['rev-parse', 'HEAD']) === binding.baseCommit, 'WORKTREE_BASE', 'Recorded worktree base changed');
    const dirty = git(binding.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']);
    ensure(!dirty, 'WORKTREE_DIRTY', 'Recorded worktree was modified outside a managed Attempt');
  }
  private attachExisting(path: string, branch: string, baseCommit: string, allowSettledChanges: boolean): void {
    const top = gitTry(path, ['rev-parse', '--show-toplevel']);
    ensure(top && realpathSync(top) === realpathSync(path), 'WORKTREE_IDENTITY', 'Existing path is not the planned worktree');
    ensure(gitTry(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']) === branch, 'WORKTREE_BRANCH', 'Existing worktree branch mismatch');
    ensure(git(path, ['rev-parse', 'HEAD']) === baseCommit, 'WORKTREE_BASE', 'Existing worktree base mismatch');
    if (allowSettledChanges) return;
    ensure(!git(path, ['status', '--porcelain=v1', '--untracked-files=all']), 'WORKTREE_DIRTY', 'Existing worktree is dirty');
  }
  /** A retry may reuse a failed Task's Worktree only when the previous Attempt is
   * settled, has no unresolved external operation, and no Writer or fence hold
   * remains. Unaccepted files stay in place for the new Attempt to overwrite;
   * any undeclared file is still rejected by commitResult. */
  private canResumeSettledWorktree(task: Task, path: string): boolean {
    const previous = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.taskId === task.id && record.evidenceType === 'WORKTREE_BINDING').at(-1));
    if (!previous) return false;
    let binding: WorktreeBinding;
    try { binding = BindingSchema.parse({ ...(this.deps.evidence.inspect(previous).content as Record<string, unknown>), bindingEvidenceId: previous.id }); } catch { return false; }
    if (binding.worktreePath !== path || binding.worktreePath === '' || binding.alias !== this.aliasFor(task)) return false;
    const attempt = this.deps.kernel.store.atomic(tx => tx.get('task_attempts', binding.attemptId));
    if (!['FAILED', 'INTERRUPTED', 'CANCELLED', 'UNKNOWN'].includes(attempt.status)) return false;
    const operations = this.deps.kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === attempt.id));
    if (operations.some(operation => !['SUCCEEDED', 'FAILED', 'CANCELLED', 'PREPARED'].includes(operation.status))) return false;
    const fence = this.deps.kernel.store.databaseBinding?.() as { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } } | undefined;
    if (fence) {
      const row = fence.prepare('SELECT state FROM workspace_fences WHERE identity=?').get(workspaceIdentity(path)) as { state?: string } | undefined;
      if (row && row.state !== 'RELEASED') return false;
    }
    const sessions = this.deps.agents?.store.atomic(tx => tx.agentList('agent_sessions').filter(session => session.workspaceAlias === binding.alias && session.status !== 'CLOSED')) ?? [];
    return sessions.length === 0;
  }
  bindingFor(attemptId: string): WorktreeBinding | null {
    const memory = this.bindings.get(attemptId); if (memory) return memory;
    const record = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attemptId && e.evidenceType === 'WORKTREE_BINDING').at(-1));
    if (!record) return null;
    const inspected = this.deps.evidence.inspect(record); ensure(inspected.valid, 'WORKTREE_EVIDENCE', inspected.reason);
    const binding = BindingSchema.parse({ ...(inspected.content as Record<string, unknown>), bindingEvidenceId: record.id }); this.bindings.set(attemptId, binding); return binding;
  }
  resultFor(attemptId: string): WorktreeResult | null {
    const memory = this.results.get(attemptId); if (memory) return memory;
    const record = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attemptId && e.evidenceType === 'WORKTREE_RESULT').at(-1));
    if (!record) return null;
    const inspected = this.deps.evidence.inspect(record); ensure(inspected.valid, 'WORKTREE_EVIDENCE', inspected.reason);
    // The Evidence blob is written before its own id exists; bind it on read so a
    // new process can reconstruct the exact result identity.
    const result = ResultSchema.parse({ ...(inspected.content as Record<string, unknown>), resultEvidenceId: record.id }); this.results.set(attemptId, result); return result;
  }
  /** Commits only files the accepted Task produced. Undeclared writes are refused
   * and the worktree stays available for inspection. */
  commitResult(task: Task, attempt: TaskAttempt, acceptanceId: string): WorktreeResult {
    const prior = this.resultFor(attempt.id); if (prior) return prior;
    const binding = this.bindingFor(attempt.id); ensure(binding, 'WORKTREE_BINDING', 'Worktree was not provisioned for this Attempt');
    const acceptance = this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(acceptanceId));
    ensure(acceptance.taskId === task.id, 'WORKTREE_ACCEPTANCE', 'Acceptance belongs to another Task');
    const artifacts = acceptance.artifactEvidenceIds.map(id => {
      const record = this.deps.kernel.store.atomic(tx => tx.get('evidence_records', id)), inspected = this.deps.evidence.inspect(record);
      ensure(inspected.valid, 'WORKTREE_EVIDENCE', inspected.reason);
      return z.object({ runtimeSource: z.object({ name: Text, observedHash: z.string() }) }).parse(inspected.content).runtimeSource;
    });
    const allowed = new Set([...artifacts.map(a => normalize(a.name).replace(/\\/g, '/')), ...binding.expectedModifiedPaths.map(p => normalize(p).replace(/\\/g, '/'))]);
    const changed = statusPaths(git(binding.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']));
    for (const path of changed) {
      ensure(safeRelative(path), 'WORKTREE_PATH', 'Changed path is not relative');
      ensure(allowed.has(path), 'WORKTREE_UNEXPECTED_PATH', `Undeclared worktree write: ${path}`);
    }
    for (const artifact of artifacts) ensure(existsSync(join(binding.worktreePath, artifact.name)), 'WORKTREE_ARTIFACT', `Accepted artifact is absent: ${artifact.name}`);
    git(binding.worktreePath, ['add', '-A']);
    const staged = git(binding.worktreePath, ['diff', '--cached', '--name-only']).split(/\r?\n/).filter(Boolean).map(path => normalize(path).replace(/\\/g, '/'));
    for (const path of staged) ensure(changed.includes(path), 'WORKTREE_STAGING', `Unexpected staged path: ${path}`);
    // A re-executed Task whose baseline already contains the accepted bytes
    // produces no tree change. That is a real, auditable outcome, not a failure:
    // the acceptance Evidence is authoritative and the empty commit keeps history.
    const message = changed.length ? `task(${task.spec.key}): accepted attempt ${attempt.id}` : `task(${task.spec.key}): accepted attempt ${attempt.id} (no file change)`;
    git(binding.worktreePath, ['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', ...(changed.length ? [] : ['--allow-empty']), '-m', message]);
    const commit = git(binding.worktreePath, ['rev-parse', 'HEAD']);
    const tree = git(binding.worktreePath, ['rev-parse', 'HEAD^{tree}']);
    const parent = git(binding.worktreePath, ['rev-parse', 'HEAD^']);
    ensure(parent === binding.baseCommit, 'WORKTREE_PARENT', 'Task commit is not based on the recorded base');
    const files = changed.map(path => ({ path, sha256: createHash('sha256').update(readFileSync(join(binding.worktreePath, path))).digest('hex') }));
    const content = { taskKey: task.spec.key, attemptId: attempt.id, acceptanceId, commit, tree, parent, branch: binding.branch, baseCommit: binding.baseCommit, files, bindingEvidenceId: binding.bindingEvidenceId };
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-worktree-integration').record({
      attemptId: attempt.id, operationId: null, evidenceType: 'WORKTREE_RESULT', content,
    }, `auto/worktree/${attempt.id}/result`);
    this.deps.evidence.verify(evidence.id);
    const result = ResultSchema.parse({ ...content, resultEvidenceId: evidence.id }); this.results.set(attempt.id, result); return result;
  }
  /** Evidence snapshot of a settled Worktree's uncommitted changes. It is
   * read-only and carries the real diff so a new Attempt continues existing work
   * instead of redoing it or receiving the whole historical transcript. */
  resumeSnapshot(attemptId: string): { baseCommit: string; head: string; branch: string; paths: { path: string; sha256: string | null; status: string }[]; diffStat: string; diff: string; truncated: boolean } | null {
    const binding = this.bindingFor(attemptId);
    if (!binding || !existsSync(binding.worktreePath)) return null;
    const status = git(binding.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']);
    if (!status) return null;
    const lines = status.split(/\r?\n/).filter(Boolean);
    const paths = statusPaths(status).map(path => {
      const absolute = join(binding.worktreePath, path);
      return { path, sha256: existsSync(absolute) ? createHash('sha256').update(readFileSync(absolute)).digest('hex') : null, status: lines.find(line => line.includes(path))?.slice(0, 2) ?? '??' };
    });
    const diffStat = git(binding.worktreePath, ['diff', '--stat']);
    const tracked = gitTry(binding.worktreePath, ['diff', '--']) ?? '';
    // New approved outputs are untracked, so `git diff` omits them. Include a
    // bounded preview so the next Attempt sees the real bytes it is continuing.
    let budget = 48 * 1024;
    const untracked: string[] = [];
    for (const item of paths) {
      if (!item.status.includes('?') || !item.sha256 || budget <= 0) continue;
      const content = readFileSync(join(binding.worktreePath, item.path), 'utf8').slice(0, Math.min(8192, budget));
      budget -= content.length;
      untracked.push(`--- untracked ${item.path}\n${content}${content.length >= 8192 ? '\n[truncated]' : ''}`);
    }
    const combined = [tracked, ...untracked].filter(Boolean).join('\n');
    return { baseCommit: binding.baseCommit, head: git(binding.worktreePath, ['rev-parse', 'HEAD']), branch: binding.branch, paths, diffStat, diff: combined.slice(0, 64 * 1024), truncated: combined.length > 64 * 1024 };
  }
  /** Deletion is permitted only for a settled, integrated Task whose writers are
   * provably closed and whose fence is no longer held. UNKNOWN never deletes. */
  cleanup(attemptId: string): { removed: boolean; reason: string } {
    const binding = this.bindingFor(attemptId); if (!binding) return { removed: false, reason: 'NO_BINDING' };
    const attempt = this.deps.kernel.store.atomic(tx => tx.get('task_attempts', attemptId));
    if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(attempt.status)) return { removed: false, reason: 'ATTEMPT_NOT_ENDED' };
    const ops = this.deps.kernel.store.atomic(tx => tx.list('external_operations').filter(o => o.attemptId === attemptId));
    if (ops.some(o => !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(o.status))) return { removed: false, reason: 'UNKNOWN_OPERATION' };
    const sessions = this.deps.agents?.store.atomic(tx => tx.agentList('agent_sessions').filter(s => s.workspaceAlias === binding.alias && s.status !== 'CLOSED')) ?? [];
    if (sessions.length) return { removed: false, reason: 'WRITER_NOT_TERMINATED' };
    const held = this.deps.agents?.writerFence?.held().filter(row => row.identity === workspaceIdentity(binding.worktreePath)) ?? [];
    if (held.length) return { removed: false, reason: 'FENCE_HELD' };
    if (!this.resultFor(attemptId)) return { removed: false, reason: 'RESULT_NOT_COMMITTED' };
    const merge = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').some(e => e.attemptId === attemptId && e.evidenceType === 'INTEGRATION_MERGE'));
    if (!merge) return { removed: false, reason: 'NOT_INTEGRATED' };
    if (gitTry(binding.worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']) !== '') return { removed: false, reason: 'DIRTY_WORKTREE' };
    try { git(this.repositoryRoot, ['worktree', 'remove', binding.worktreePath]); this.bindings.delete(attemptId); this.results.delete(attemptId); return { removed: true, reason: 'REMOVED' }; }
    catch { return { removed: false, reason: 'REMOVE_FAILED' }; }
  }
}
