import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DomainEventSchema, Key, Text, type Task } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import { defaultRetry } from '../../domain/event/engine.js';
import type { DomainEvent } from '../../domain/models.js';
import type { ConsumerContext } from '../events/consumer.js';
import type { Core as CoreValue } from '../core.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import type { RuntimeSecurity } from '../security/runtime-security.js';
import type { AgentOrchestrator } from '../agents/orchestrator.js';
import type { GitWorktreeService } from '../workspace/worktrees.js';
import { evaluateIntegration, type IntegrationHostConfig } from './integration.js';
import { CoverageSchema, CoverageBindingsSchema } from './criterion-coverage.js';
import { FakeFormalPolicySchema, type FakeFormalInput, type FakeIntegrationProof } from './formal-fake.js';
import { workspaceIdentity, WorkspaceFence } from '../../infrastructure/persistence/sqlite/workspace-fence.js';

export const IntegrationConfigSchema = z.strictObject({
  root: Text,
  branch: z.string().regex(/^[A-Za-z0-9_./-]{1,200}$/),
  check: z.strictObject({ executable: Text, args: z.array(z.string()), timeoutMs: z.number().int().min(1).max(300000) }),
  formal: z.strictObject({ contract: z.json(), coverage: z.json(), policy: z.json() }).optional(),
});
export type IntegrationConfig = z.infer<typeof IntegrationConfigSchema>;

const MergeContent = z.strictObject({
  taskKey: Key, attemptId: z.string(), acceptanceId: z.string(), resultEvidenceId: z.string(), snapshotDigest: Text, branch: Text, taskCommit: Text, taskTree: Text,
  mergeCommit: Text, mergeTree: Text, integrationHead: Text, baseCommit: Text,
  files: z.array(z.strictObject({ path: Text, sha256: z.string().regex(/^[a-f0-9]{64}$/) })),
});
type MergeRecord = z.infer<typeof MergeContent>;
const ConflictContent = z.strictObject({ taskKey: Key, taskCommit: Text, attemptedHead: Text, conflictPaths: z.array(Text), detail: Text });
type ConflictRecord = z.infer<typeof ConflictContent>;
const AcceptanceContent = z.strictObject({
  gate: Key, planVersionId: z.string(), taskKeys: z.array(Key), taskAcceptanceIds: z.array(z.string()),
  baseCommit: Text, mergeCommit: Text, treeHash: Text,
  check: z.strictObject({ status: z.enum(['CHECKS_PASSED', 'REJECTED', 'UNKNOWN']), exitCode: z.number(), detail: Text }),
  files: z.array(z.strictObject({ path: Text, sha256: z.string().regex(/^[a-f0-9]{64}$/) })),
  manifest: z.array(z.strictObject({ taskKey: Key, commit: Text, tree: Text, acceptanceId: z.string(), snapshotDigest: Text, evidenceId: z.string() })),
  recordedAt: Text,
});
type AcceptanceRecord = z.infer<typeof AcceptanceContent>;
const GateEventSchema = z.strictObject({ gate: Key, acceptanceEvidenceId: z.string(), mergeCommit: Text, treeHash: Text, checkStatus: Text });

export interface FormalAcceptancePort {
  issue(input: { planVersionId: string; contract: unknown; coverage: unknown; bindings: unknown; policy: unknown }): FakeIntegrationProof;
  integration(input: FakeFormalInput, key: string): { status: string };
  milestone(input: FakeFormalInput, milestoneKey: string, integrationKey: string, key: string): { status: string };
  project(input: FakeFormalInput, integrationKey: string, milestoneKeys: string[], key: string): { status: string };
  history(key: string): { status: string };
  currentEffectiveness(input: FakeFormalInput, key: string): string;
  /** Trusted verifier-hold settlement. It is optional so a proof port that never
   * takes a workspace hold does not need to implement it. */
  settle?(proofId: string, requested: 'RELEASE' | 'EVALUATE', reason: string): { action: string; state: string; evidenceId: string | null };
}
export interface IntegrationDeps {
  readonly core: CoreValue; readonly kernel: ExecutionKernel; readonly evidence: EvidenceService;
  readonly security: RuntimeSecurity; readonly worktrees: GitWorktreeService; readonly agents?: AgentOrchestrator;
  readonly formal?: FormalAcceptancePort;
}
export interface GateStatus {
  readonly gate: string; readonly taskKeys: readonly string[]; readonly status: 'PENDING' | 'ACCEPTED' | 'CONFLICT' | 'CHECK_REJECTED' | 'UNKNOWN';
  readonly mergeCommit: string | null; readonly treeHash: string | null; readonly current: 'CURRENT' | 'STALE' | 'UNKNOWN'; readonly reasons: readonly string[];
}
export interface IntegrationStatus {
  readonly state: 'DISABLED' | 'IDLE' | 'MERGED' | 'ACCEPTED' | 'CONFLICT' | 'CHECK_REJECTED' | 'UNKNOWN' | 'INACTIVE';
  readonly integrationRoot: string; readonly head: string | null; readonly tree: string | null;
  readonly mergedTaskKeys: readonly string[]; readonly gates: readonly GateStatus[];
  readonly formalStatus: 'NONE' | 'INTEGRATION_ACCEPTED' | 'READY_FOR_HUMAN_ACCEPTANCE' | 'FAILED';
  readonly reasons: readonly string[];
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function gitTry(repository: string, args: readonly string[]): string | null {
  try { return git(repository, args); } catch { return null; }
}
export interface MergeOutcome { readonly status: 'MERGED' | 'CONFLICT' | 'UNKNOWN'; readonly mergeCommit: string | null; readonly mergeTree: string | null; readonly conflictPaths: readonly string[]; readonly detail: string }
/** Deterministic no-conflict-only merge. A conflict is aborted and reported,
 * never resolved by choosing one side or by trusting generated advice. */
export function mergeBranch(worktreePath: string, branch: string, message: string): MergeOutcome {
  try {
    execFileSync('git', ['-C', worktreePath, '-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'merge', '--no-ff', '--no-edit', '-m', message, branch], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true });
  } catch (error) {
    const unmerged = gitTry(worktreePath, ['diff', '--name-only', '--diff-filter=U']);
    const conflictPaths = (unmerged ?? '').split(/\r?\n/).filter(Boolean).map(line => normalize(line).replace(/\\/g, '/'));
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'merge failed';
    if (conflictPaths.length) {
      const aborted = gitTry(worktreePath, ['merge', '--abort']);
      return { status: 'CONFLICT', mergeCommit: null, mergeTree: null, conflictPaths, detail: aborted === null ? `${detail}; merge abort was not confirmed` : detail };
    }
    return { status: 'UNKNOWN', mergeCommit: null, mergeTree: null, conflictPaths: [], detail };
  }
  return { status: 'MERGED', mergeCommit: git(worktreePath, ['rev-parse', 'HEAD']), mergeTree: git(worktreePath, ['rev-parse', 'HEAD^{tree}']), conflictPaths: [], detail: 'Merged without conflict' };
}

/** Host-owned integration over real Git worktrees. Every gate acceptance is
 * bound to the current integrated tree, the accepted Task attempts and a real
 * command exit. It adds no second scheduler or acceptance state machine. */
export class GitIntegrationCoordinator {
  private readonly merged = new Map<string, MergeRecord>();
  private readonly conflicts = new Map<string, ConflictRecord>();
  private readonly acceptances = new Map<string, { evidenceId: string; record: AcceptanceRecord }>();
  private formalStatus: IntegrationStatus['formalStatus'] = 'NONE';
  private formalInput: FakeFormalInput | null = null;
  private formalProjectKey: string | null = null;
  private restoredFor: string | null = null;
  private reasons: string[] = [];
  private readonly repositoryRoot: string;
  private readonly root: string;
  constructor(private readonly deps: IntegrationDeps, private readonly config: IntegrationConfig, private readonly projectId: string, private readonly planId: string) {
    IntegrationConfigSchema.parse(config);
    ensure(isAbsolute(config.root), 'INTEGRATION_CONFIG', 'Integration worktree must be absolute');
    this.root = resolve(config.root);
    this.repositoryRoot = deps.worktrees.repositoryPath;
    ensure(isAbsolute(this.repositoryRoot), 'INTEGRATION_CONFIG', 'Repository root is required');
  }
  private activeVersion() {
    try {
      const plan = this.deps.core.getPlan(this.planId);
      ensure(plan.projectId === this.projectId && plan.activeVersionId, 'INACTIVE_PLAN', 'Active plan required');
      const version = this.deps.core.getVersion(plan.activeVersionId);
      ensure(version.status === 'APPROVED' && version.approval?.contentHash === version.contentHash && this.deps.kernel.runtime.hash(version.snapshot) === version.contentHash, 'INACTIVE_PLAN', 'Approved current plan required');
      const run = this.deps.core.getRun(plan.runId);
      ensure(run.state === 'ACTIVE', 'INACTIVE_PLAN', 'Active run required');
      return version;
    } catch { return null; }
  }
  private securityAllows(): boolean { try { return this.deps.security.check(this.projectId, 'HOST_PAUSE').allowed; } catch { return false; } }
  private ensureWorktree(): void {
    if (existsSync(this.root)) {
      ensure(realpathSync(this.root) === this.root, 'INTEGRATION_WORKTREE', 'Integration Worktree must be canonical');
      const top = gitTry(this.root, ['rev-parse', '--show-toplevel']);
      ensure(top !== null && realpathSync(top) === realpathSync(this.root), 'INTEGRATION_WORKTREE', 'Integration path is not a Git worktree');
      ensure(gitTry(this.root, ['symbolic-ref', '--quiet', '--short', 'HEAD']) === this.config.branch, 'INTEGRATION_WORKTREE', 'Integration branch mismatch');
      return;
    }
    const existingBranch = gitTry(this.repositoryRoot, ['rev-parse', '--verify', `refs/heads/${this.config.branch}`]);
    if (existingBranch) git(this.repositoryRoot, ['worktree', 'add', this.root, this.config.branch]);
    else git(this.repositoryRoot, ['worktree', 'add', '-b', this.config.branch, this.root, this.deps.worktrees.baseCommit]);
    git(this.repositoryRoot, ['worktree', 'prune']);
  }
  private head(): string | null { return gitTry(this.root, ['rev-parse', 'HEAD']); }
  private tree(): string | null { return gitTry(this.root, ['rev-parse', 'HEAD^{tree}']); }
  private isAncestor(commit: string): boolean {
    try { execFileSync('git', ['-C', this.root, 'merge-base', '--is-ancestor', commit, 'HEAD'], { stdio: 'ignore', timeout: 10000, windowsHide: true }); return true; }
    catch { return false; }
  }
  private taskHeads(tasks: readonly Task[]) { return this.deps.kernel.store.atomic(tx => tx.list('execution_heads').filter(head => tasks.some(task => task.id === head.taskId))); }
  /** Restores merge and conflict facts after a restart, using the same durable
   * Evidence that integration acceptance was bound to. */
  private restore(planVersionId: string): void {
    if (this.restoredFor === planVersionId) return;
    // Integration facts are per PlanVersion. Carrying a previous version's merge
    // set into a new plan would let an old Task key satisfy a new gate.
    this.merged.clear(); this.conflicts.clear(); this.acceptances.clear();
    const records = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.planVersionId === planVersionId));
    for (const record of records) {
      const inspected = this.deps.evidence.inspect(record); if (!inspected.valid) continue;
      if (record.evidenceType === 'INTEGRATION_MERGE') {
        const parsed = MergeContent.safeParse(inspected.content); if (parsed.success) this.merged.set(parsed.data.taskKey, parsed.data);
      }
      if (record.evidenceType === 'INTEGRATION_CONFLICT') {
        const parsed = ConflictContent.safeParse(inspected.content); if (parsed.success) this.conflicts.set(parsed.data.taskCommit, parsed.data);
      }
    }
    this.restoredFor = planVersionId;
  }
  private gateTasks(version: ReturnType<GitIntegrationCoordinator['activeVersion']>): Map<string, string[]> {
    const map = new Map<string, string[]>(); if (!version) return map;
    const direct = new Map<string, string[]>();
    // Build predecessor lists deterministically.
    for (const edge of version.snapshot.dependencies) direct.set(edge.successor, [...(direct.get(edge.successor) ?? []), edge.predecessor]);
    const collect = (key: string, seen: Set<string>): string[] => {
      for (const predecessor of direct.get(key) ?? []) if (!seen.has(predecessor)) { seen.add(predecessor); collect(predecessor, seen); }
      return [...seen];
    };
    for (const spec of version.snapshot.tasks) {
      if (!spec.integrationGate) continue;
      const keys = collect(spec.key, new Set<string>());
      const order = version.snapshot.tasks.map(item => item.key);
      map.set(spec.integrationGate, [...new Set([...(map.get(spec.integrationGate) ?? []), ...keys])].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    }
    return map;
  }
  private tasksFor(version: NonNullable<ReturnType<GitIntegrationCoordinator['activeVersion']>>, keys: readonly string[]): Task[] {
    return this.deps.core.tasks(version.id).filter(task => keys.includes(task.spec.key));
  }

  /** Merge accepted Task commits in approved DAG order and record real Git identities. */
  private mergeAccepted(version: NonNullable<ReturnType<GitIntegrationCoordinator['activeVersion']>>): boolean {
    this.restore(version.id);
    const tasks = this.deps.core.tasks(version.id), heads = this.taskHeads(tasks), order = version.snapshot.tasks.map(spec => spec.key);
    const predecessors = new Map<string, string[]>();
    for (const edge of version.snapshot.dependencies) predecessors.set(edge.successor, [...(predecessors.get(edge.successor) ?? []), edge.predecessor]);
    let progressed = false;
    for (const task of [...tasks].sort((a, b) => order.indexOf(a.spec.key) - order.indexOf(b.spec.key))) {
      if (task.status !== 'COMPLETED' || !task.acceptanceId) continue;
      const head = heads.find(item => item.taskId === task.id); if (!head) continue;
      if (!(predecessors.get(task.spec.key) ?? []).every(key => this.merged.has(key))) continue;
      const result = this.deps.worktrees.resultFor(head.attemptId); if (!result) continue;
      if (this.isAncestor(result.commit)) continue;
      const conflict = this.conflicts.get(result.commit);
      if (conflict) { this.reasons = [`Conflict preserved for ${task.spec.key}`]; return false; }
      if (git(this.root, ['status', '--porcelain=v1', '--untracked-files=all'])) { this.reasons = ['Integration worktree is dirty']; return false; }
      const outcome = mergeBranch(this.root, result.branch, `integrate(${task.spec.key}): ${result.commit}`);
      if (outcome.status !== 'MERGED') {
        if (outcome.status === 'CONFLICT') {
          const content = { taskKey: task.spec.key, taskCommit: result.commit, attemptedHead: this.head() ?? '', conflictPaths: [...outcome.conflictPaths], detail: outcome.detail };
          const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-integration').record({ attemptId: head.attemptId, operationId: null, evidenceType: 'INTEGRATION_CONFLICT', content }, `auto/integration/conflict/${result.commit}`);
          this.deps.evidence.verify(evidence.id);
          this.conflicts.set(result.commit, content); this.reasons = [`Integration conflict on ${task.spec.key}: ${outcome.conflictPaths.join(', ')}`];
        } else this.reasons = [`Integration merge outcome UNKNOWN for ${task.spec.key}`];
        return false;
      }
      const acceptance = this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!));
      const record: MergeRecord = { taskKey: task.spec.key, attemptId: head.attemptId, acceptanceId: task.acceptanceId, resultEvidenceId: result.resultEvidenceId, snapshotDigest: acceptance.snapshotDigest, branch: result.branch, taskCommit: result.commit, taskTree: result.tree, mergeCommit: outcome.mergeCommit!, mergeTree: outcome.mergeTree!, integrationHead: outcome.mergeCommit!, baseCommit: result.baseCommit, files: result.files };
      const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-integration').record({ attemptId: head.attemptId, operationId: null, evidenceType: 'INTEGRATION_MERGE', content: record }, `auto/integration/merge/${result.commit}`);
      this.deps.evidence.verify(evidence.id);
      this.merged.set(task.spec.key, record); progressed = true; this.reasons = [];
    }
    return progressed;
  }
  private filesFor(tasks: readonly Task[]): { path: string; sha256: string }[] {
    const heads = this.taskHeads(tasks), files = new Map<string, string>();
    for (const task of tasks) {
      const head = heads.find(item => item.taskId === task.id), acceptance = this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!));
      ensure(head && acceptance.taskId === task.id, 'INTEGRATION_TASK', 'Current accepted Task required');
      for (const id of acceptance.artifactEvidenceIds) {
        const record = this.deps.kernel.store.atomic(tx => tx.get('evidence_records', id)), inspected = this.deps.evidence.inspect(record);
        ensure(inspected.valid, 'INTEGRATION_ARTIFACT', inspected.reason);
        const source = z.object({ runtimeSource: z.object({ name: Text, observedHash: z.string() }) }).parse(inspected.content).runtimeSource;
        const old = files.get(source.name); ensure(!old || old === source.observedHash, 'INTEGRATION_ARTIFACT', 'Artifact name has conflicting hashes');
        files.set(source.name, source.observedHash);
      }
    }
    ensure(files.size > 0, 'INTEGRATION_ARTIFACT', 'Accepted Tasks produced no artifacts');
    return [...files].map(([path, sha256]) => ({ path, sha256 }));
  }
  private acceptanceFor(gate: string, planVersionId: string): { evidenceId: string; record: AcceptanceRecord } | null {
    const memoryKey = `${planVersionId}/${gate}`, memory = this.acceptances.get(memoryKey); if (memory) return memory;
    const candidates = this.deps.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.evidenceType === 'INTEGRATION_ACCEPTANCE' && e.planVersionId === planVersionId));
    for (const record of [...candidates].reverse()) {
      const inspected = this.deps.evidence.inspect(record); if (!inspected.valid) continue;
      const parsed = AcceptanceContent.safeParse(inspected.content); if (!parsed.success || parsed.data.gate !== gate) continue;
      const found = { evidenceId: record.id, record: parsed.data }; this.acceptances.set(memoryKey, found); return found;
    }
    return null;
  }
  private verifyAcceptance(gate: string, tasks: readonly Task[], planVersionId: string): 'CURRENT' | 'STALE' | 'UNKNOWN' {
    try {
      const acceptance = this.acceptanceFor(gate, planVersionId); if (!acceptance) return 'UNKNOWN';
      if (this.head() !== acceptance.record.mergeCommit || this.tree() !== acceptance.record.treeHash) return 'STALE';
      const heads = this.taskHeads(tasks);
      for (const task of tasks) {
        const head = heads.find(item => item.taskId === task.id);
        if (!head || task.status !== 'COMPLETED' || task.acceptanceId !== acceptance.record.taskAcceptanceIds[acceptance.record.taskKeys.indexOf(task.spec.key)]) return 'STALE';
      }
      for (const file of acceptance.record.files) {
        const path = join(this.root, file.path);
        if (!existsSync(path) || createHash('sha256').update(readFileSync(path)).digest('hex') !== file.sha256) return 'STALE';
      }
      return 'CURRENT';
    } catch { return 'UNKNOWN'; }
  }
  private runCheck(version: NonNullable<ReturnType<GitIntegrationCoordinator['activeVersion']>>, gate: string, tasks: readonly Task[]): { status: 'CHECKS_PASSED' | 'REJECTED' | 'UNKNOWN'; exitCode: number; detail: string; evidenceId: string } {
    const files = this.filesFor(tasks), config: IntegrationHostConfig = { projectId: this.projectId, planVersionId: version.id, root: this.root, taskIds: tasks.map(task => task.id), files, executable: this.config.check.executable, args: this.config.check.args, timeoutMs: this.config.check.timeoutMs };
    ensure(isAbsolute(config.executable), 'INTEGRATION_CONFIG', 'Check executable must be absolute');
    const db = this.deps.kernel.store.databaseBinding?.() as DatabaseSync | undefined;
    let token: { identity: string; owner: string; generation: number } | null = null;
    if (db) token = new WorkspaceFence(db).acquire(this.root, `git-integration/${this.deps.kernel.runtime.hash({ gate, tree: this.head() })}`.slice(0, 4000));
    if (db && token) new WorkspaceFence(db).assertHeldForPath(token, this.root);
    let result: { status: 'CHECKS_PASSED' | 'REJECTED' | 'UNKNOWN'; detail: string };
    try {
      const evaluated = evaluateIntegration(this.deps.kernel, this.deps.evidence, config, `auto/integration/${version.id}/${gate}/${this.deps.kernel.runtime.hash({ files, tasks: tasks.map(t => t.acceptanceId) })}`, () => !!this.activeVersion() && this.securityAllows());
      result = { status: evaluated.status, detail: evaluated.detail };
    } catch (error) {
      result = { status: 'UNKNOWN', detail: error instanceof Error ? error.message.slice(0, 300) : 'check failed' };
    }
    const exitCode = result.status === 'CHECKS_PASSED' ? 0 : result.status === 'REJECTED' ? 1 : 2;
    const attemptId = this.taskHeads(tasks)[0]?.attemptId; ensure(attemptId, 'INTEGRATION_TASK', 'Integration check requires an accepted Attempt');
    const content = { gate, planVersionId: version.id, tree: this.head(), status: result.status, exitCode, detail: result.detail };
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-integration').record({ attemptId, operationId: null, evidenceType: 'INTEGRATION_CHECK', content }, `auto/integration/check/${version.id}/${gate}/${this.deps.kernel.runtime.hash(content)}`);
    if (db && token) {
      const fence = new WorkspaceFence(db);
      try { result.status === 'UNKNOWN' ? fence.quarantine(token) : fence.release(token); } catch { /* keep durable hold */ }
    }
    return { ...result, exitCode, evidenceId: evidence.id };
  }
  advance(): boolean {
    if (!this.securityAllows() || !this.activeVersion()) { this.reasons = ['Project paused or plan inactive']; return false; }
    const version = this.activeVersion()!; let progressed = false;
    try { this.ensureWorktree(); } catch (error) { this.reasons = [`Integration worktree unavailable: ${error instanceof Error ? error.message.slice(0, 200) : 'error'}`]; return false; }
    progressed = this.mergeAccepted(version) || progressed;
    const gates = this.gateTasks(version);
    for (const [gate, keys] of gates) {
      const tasks = this.tasksFor(version, keys);
      if (!tasks.length || tasks.some(task => task.status !== 'COMPLETED' || !task.acceptanceId)) continue;
      if (!tasks.every(task => this.merged.has(task.spec.key))) continue;
      const existingAcceptance = this.acceptanceFor(gate, version.id); if (existingAcceptance) continue;
      const check = this.runCheck(version, gate, tasks);
      if (check.status !== 'CHECKS_PASSED') { this.reasons = [`Integration check ${check.status} for gate ${gate}`]; continue; }
      progressed = this.recordGate(version, gate, tasks, check) || progressed;
    }
    if (this.config.formal && this.deps.formal && gates.size === 0 && !this.acceptanceFor('integration', version.id)) {
      const tasks = this.deps.core.tasks(version.id);
      if (tasks.length && tasks.every(task => task.status === 'COMPLETED' && !!task.acceptanceId && this.merged.has(task.spec.key))) {
        const check = this.runCheck(version, 'integration', tasks);
        if (check.status === 'CHECKS_PASSED') progressed = this.recordGate(version, 'integration', tasks, check) || progressed;
      }
    }
    if (this.config.formal && this.deps.formal) progressed = this.runFormal(version) || progressed;
    return progressed;
  }
  private recordGate(version: NonNullable<ReturnType<GitIntegrationCoordinator['activeVersion']>>, gate: string, tasks: readonly Task[], check: ReturnType<GitIntegrationCoordinator['runCheck']>): boolean {
    const heads = this.taskHeads(tasks), files = this.filesFor(tasks);
    const manifest = files.map(file => {
      const record = [...this.merged.values()].find(item => item.files.some(entry => entry.path === file.path));
      ensure(record, 'INTEGRATION_MANIFEST', 'Merged source is missing from the manifest');
      return { taskKey: record.taskKey, commit: record.taskCommit, tree: record.taskTree, acceptanceId: record.acceptanceId, snapshotDigest: record.snapshotDigest, evidenceId: record.resultEvidenceId };
    });
    const record: AcceptanceRecord = { gate, planVersionId: version.id, taskKeys: tasks.map(task => task.spec.key), taskAcceptanceIds: tasks.map(task => task.acceptanceId!), baseCommit: this.deps.worktrees.baseCommit, mergeCommit: this.head()!, treeHash: this.tree()!, check, files, manifest, recordedAt: this.deps.kernel.runtime.now() };
    const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-integration').record({ attemptId: heads[0]!.attemptId, operationId: null, evidenceType: 'INTEGRATION_ACCEPTANCE', content: record }, `auto/integration/acceptance/${version.id}/${gate}/${this.deps.kernel.runtime.hash(record)}`);
    this.deps.evidence.verify(evidence.id);
    this.acceptances.set(`${version.id}/${gate}`, { evidenceId: evidence.id, record });
    const detail = GateEventSchema.parse({ gate, acceptanceEvidenceId: evidence.id, mergeCommit: record.mergeCommit, treeHash: record.treeHash, checkStatus: check.status });
    this.deps.kernel.command('git-integration-accepted', `auto/integration/event/${version.id}/${gate}/${evidence.id}`, { evidenceId: evidence.id, gate }, z.strictObject({ eventId: z.string() }), tx => {
      const current = tx.repositories.versions.get(version.id), plan = tx.repositories.plans.get(current.planId);
      ensure(plan.activeVersionId === version.id && current.status === 'APPROVED' && current.approval?.contentHash === current.contentHash, 'INTEGRATION_STALE', 'Plan changed before integration event');
      const eventId = this.deps.kernel.runtime.id(), now = this.deps.kernel.runtime.now();
      tx.repositories.events.append(DomainEventSchema.parse({ id: eventId, eventType: 'delivery.integration_accepted', aggregateType: 'project', aggregateId: this.projectId, projectId: this.projectId, runId: plan.runId, planVersionId: version.id, aggregateSequence: tx.repositories.events.nextSequence(this.projectId), payload: { kind: 'execution', entityId: evidence.id, entityType: 'integration_acceptance', status: 'ACCEPTED', detail: JSON.stringify(detail) }, occurredAt: now, recordedAt: now, idempotencyKey: `delivery/integration-accepted/${evidence.id}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: evidence.id, causationId: null }));
      return { eventId };
    });
    this.reasons = [];
    return true;
  }
  private runFormal(version: NonNullable<ReturnType<GitIntegrationCoordinator['activeVersion']>>): boolean {
    if (this.formalStatus === 'READY_FOR_HUMAN_ACCEPTANCE' || this.formalStatus === 'FAILED') return false;
    const tasks = this.deps.core.tasks(version.id);
    if (tasks.some(task => task.status !== 'COMPLETED' || !task.acceptanceId) || !tasks.every(task => this.merged.has(task.spec.key))) return false;
    let proofId: string | null = null, reached = false;
    try {
      const coverage = CoverageSchema.parse(this.config.formal!.coverage), policy = FakeFormalPolicySchema.parse(this.config.formal!.policy), bindings = this.bindingsFor(tasks, coverage);
      const inputBase = { planVersionId: version.id, contract: this.config.formal!.contract, coverage: this.config.formal!.coverage, policy: this.config.formal!.policy, bindings, root: this.root };
      const proof = this.deps.formal!.issue(inputBase);
      proofId = proof.id;
      ensure(proof.rootIdentity === workspaceIdentity(this.root), 'INTEGRATION_ROOT', 'Formal proof root differs from the integration worktree');
      const input: FakeFormalInput = { ...inputBase, proofKey: proof.id };
      const integrationKey = `auto/formal/${proof.id}/integration`, milestoneKeys: string[] = [];
      ensure(this.deps.formal!.integration(input, integrationKey).status === 'ACCEPTED', 'INTEGRATION_FORMAL', 'Formal integration acceptance did not pass');
      for (const milestone of policy.milestones) {
        const key = `auto/formal/${proof.id}/milestone/${milestone.key}`;
        ensure(this.deps.formal!.milestone(input, milestone.key, integrationKey, key).status === 'ACCEPTED', 'INTEGRATION_FORMAL', `Milestone ${milestone.key} was not accepted`);
        milestoneKeys.push(key);
        // The formal host records its own proof receipt. The durable Plan milestone
        // must move to ACCEPTED with that proof so a restart, report or downstream
        // reader never sees READY_FOR_HUMAN_ACCEPTANCE with PENDING milestones.
        const formalRecord = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(key));
        const record = formalRecord ? z.object({ id: z.string(), snapshotHash: z.string() }).passthrough().parse(formalRecord.result) : null;
        const coreMilestone = this.deps.core.milestones(version.id).find(item => item.spec.key === milestone.key);
        if (record && coreMilestone && coreMilestone.status !== 'ACCEPTED') {
          const milestoneTasks = this.deps.core.tasks(version.id)
            .filter(task => coreMilestone.spec.taskKeys.includes(task.spec.key))
            .sort((a, b) => a.spec.key.localeCompare(b.spec.key));
          const coreDigest = this.deps.kernel.runtime.hash(milestoneTasks.map(task => ({ taskId: task.id, snapshotDigest: task.submission?.snapshotDigest ?? null })));
          const evidence = this.deps.evidence.recorder('SYSTEM_VERIFICATION', 'git-integration-formal').record({
            projectId: this.projectId, operationId: null, evidenceType: 'MILESTONE_ACCEPTANCE',
            content: { milestoneKey: milestone.key, formalRecordId: record.id, formalSnapshotHash: record.snapshotHash, coreSnapshotDigest: coreDigest, trustScope: proof.scope, note: 'Formal milestone acceptance; human final approval remains required' },
          }, `auto/formal/${proof.id}/milestone-acceptance/${milestone.key}`);
          this.deps.evidence.verify(evidence.id);
          this.deps.core.acceptMilestone(coreMilestone.id, coreDigest, evidence.id, `auto/formal/${proof.id}/milestone-core/${milestone.key}`);
        }
      }
      ensure(this.deps.formal!.project(input, integrationKey, milestoneKeys, `auto/formal/${proof.id}/project`).status === 'READY_FOR_HUMAN_ACCEPTANCE', 'INTEGRATION_FORMAL', 'Project acceptance did not reach the human gate');
      this.formalStatus = 'READY_FOR_HUMAN_ACCEPTANCE'; this.formalInput = input; this.formalProjectKey = `auto/formal/${proof.id}/project`; this.reasons = [];
      reached = true;
      return true;
    } catch (error) {
      this.formalStatus = 'FAILED'; this.reasons = [`Formal integration failed: ${error instanceof Error ? error.message.slice(0, 300) : 'unknown'}`]; return false;
    } finally {
      // A normal completion must not leave a HELD verifier fence behind. A failure
      // is settled with the same trusted guard: release only when the proof was
      // quiescent and no writer/Session can still touch the workspace; otherwise
      // quarantine. Settlement is idempotent and never steals a newer verifier.
      if (proofId) {
        try {
          const result = this.deps.formal!.settle?.(proofId, 'RELEASE', reached
            ? 'Formal project acceptance reached READY_FOR_HUMAN_ACCEPTANCE'
            : 'Formal acceptance ended without a trusted terminal state');
          if (result && result.action === 'QUARANTINE') this.reasons = [...this.reasons, `Formal verifier fence quarantined: ${result.state}`];
        } catch (error) {
          this.reasons = [...this.reasons, `Formal verifier fence settlement failed: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`];
        }
      }
    }
  }
  private bindingsFor(tasks: readonly Task[], coverage: z.infer<typeof CoverageSchema>) {
    const taskMap = new Map(tasks.map(task => [task.spec.key, task])), artifacts: { taskKey: string; snapshotPath: string; evidenceId: string }[] = [], checks: { taskKey: string; checkId: string; evidenceId: string }[] = [];
    for (const task of tasks) {
      const acceptance = this.deps.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!));
      const sources = acceptance.artifactEvidenceIds.map(id => {
        const record = this.deps.kernel.store.atomic(tx => tx.get('evidence_records', id)), inspected = this.deps.evidence.inspect(record);
        ensure(inspected.valid, 'INTEGRATION_ARTIFACT', inspected.reason);
        return { id, name: z.object({ runtimeSource: z.object({ name: Text }) }).parse(inspected.content).runtimeSource.name };
      });
      for (const criterion of coverage.criteria) for (const item of criterion.artifacts) {
        if (item.taskKey !== task.spec.key) continue;
        if (artifacts.some(binding => binding.taskKey === item.taskKey && binding.snapshotPath === item.snapshotPath)) continue;
        const source = sources.find(item2 => normalize(item2.name).replace(/\\/g, '/') === normalize(item.snapshotPath).replace(/\\/g, '/'));
        ensure(source && taskMap.has(task.spec.key), 'INTEGRATION_ARTIFACT', `Coverage path ${item.snapshotPath} is not an accepted artifact of ${task.spec.key}`);
        artifacts.push({ taskKey: task.spec.key, snapshotPath: item.snapshotPath, evidenceId: source!.id });
      }
      for (const criterion of coverage.criteria) for (const item of criterion.checks) {
        if (item.taskKey !== task.spec.key) continue;
        if (checks.some(binding => binding.taskKey === item.taskKey && binding.checkId === item.checkId)) continue;
        const result = acceptance.checks.find(check => check.checkId === item.checkId && check.passed);
        ensure(result, 'INTEGRATION_CHECK', `Accepted check ${item.checkId} missing for ${task.spec.key}`);
        checks.push({ taskKey: task.spec.key, checkId: item.checkId, evidenceId: result!.evidenceId });
      }
    }
    return CoverageBindingsSchema.parse({ artifacts, checks });
  }
  isMergedTask(taskKey: string): boolean {
    const version = this.activeVersion(); if (version) this.restore(version.id);
    return this.merged.has(taskKey);
  }
  currentHead(): string | null { return this.head(); }
  currentEffectiveness(gate: string): 'CURRENT' | 'STALE' | 'UNKNOWN' {
    const version = this.activeVersion(); if (!version) return 'STALE';
    const keys = this.gateTasks(version).get(gate); if (!keys) return 'UNKNOWN';
    return this.verifyAcceptance(gate, this.tasksFor(version, keys), version.id);
  }
  /** Freshness of the formal layered acceptance against the integrated files. */
  formalEffectiveness(): 'CURRENT' | 'STALE' | 'UNKNOWN' {
    if (!this.formalInput || !this.formalProjectKey || !this.deps.formal) return 'UNKNOWN';
    try {
      const current = this.deps.formal.currentEffectiveness(this.formalInput, this.formalProjectKey);
      return current === 'CURRENT' ? 'CURRENT' : current === 'STALE' ? 'STALE' : 'UNKNOWN';
    } catch { return 'UNKNOWN'; }
  }
  status(): IntegrationStatus {
    const version = this.activeVersion();
    if (version) this.restore(version.id);
    if (!version) return { state: 'INACTIVE', integrationRoot: this.root, head: null, tree: null, mergedTaskKeys: [...this.merged.keys()], gates: [], formalStatus: this.formalStatus, reasons: ['Plan or run inactive'] };
    const gates = [...this.gateTasks(version)].map(([gate, keys]): GateStatus => {
      const tasks = this.tasksFor(version, keys), acceptance = this.acceptanceFor(gate, version.id), conflict = [...this.conflicts.values()].some(item => tasks.some(task => task.spec.key === item.taskKey));
      const status = conflict ? 'CONFLICT' : acceptance ? 'ACCEPTED' : 'PENDING';
      return { gate, taskKeys: keys, status, mergeCommit: acceptance?.record.mergeCommit ?? null, treeHash: acceptance?.record.treeHash ?? null, current: this.verifyAcceptance(gate, tasks, version.id), reasons: this.reasons };
    });
    const allAccepted = gates.every(gate => gate.status === 'ACCEPTED');
    // A single-Task formal project has no configured gate; its final integration
    // acceptance is the equivalent integrated state.
    const formalAccepted = !!this.acceptanceFor('integration', version.id);
    const accepted = gates.length ? allAccepted : formalAccepted;
    return { state: this.conflicts.size ? 'CONFLICT' : accepted ? 'ACCEPTED' : this.merged.size ? 'MERGED' : 'IDLE', integrationRoot: this.root, head: this.head(), tree: this.tree(), mergedTaskKeys: [...this.merged.keys()], gates, formalStatus: this.formalStatus, reasons: this.reasons };
  }
}

/** Durable event consumer. Only the integration acceptance event can release an
 * approved integration-gated Task, and Core rechecks the active plan. */
export function integrationReadinessConsumer(coordinator: GitIntegrationCoordinator) {
  return {
    spec: { name: 'integration-readiness', version: '1', eventTypes: ['delivery.integration_accepted'], ordered: true, retry: defaultRetry },
    handle(event: DomainEvent, context: ConsumerContext) {
      if (!event.planVersionId || event.payload.kind !== 'execution') return { outcome: 'NOOP' as const, detail: 'Not an integration acceptance event' };
      const detail = GateEventSchema.parse(JSON.parse(event.payload.detail));
      const released = context.core.releaseIntegrationTasks(event.planVersionId, detail.gate, context.key('release'));
      void coordinator;
      return released.length ? { outcome: 'APPLIED' as const, detail: `${released.length} integration-gated tasks released for ${detail.gate}` } : { outcome: 'NOOP' as const, detail: `No task awaited ${detail.gate}` };
    },
  };
}
