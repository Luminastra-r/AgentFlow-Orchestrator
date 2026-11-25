import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Core, openDatabase, migrate, SqliteUnitOfWork, runtime, TaskSchema, type Task, type TaskStatus, type TransitionProof, type PlanSnapshot } from '../../src/index.js';

export const now = '2026-11-02T12:00:00.000Z';
export const later = '2026-11-03T12:00:00.000Z';
export const hash = 'a'.repeat(64);
export function snapshot(keys = ['A', 'B', 'C', 'D']): PlanSnapshot {
  return { requirements: ['R1'], tasks: keys.map(key => ({ key, title: key, requirementIds: ['R1'], expectedOutputs: ['artifact'], requiredChecks: ['test'], reviewerRequired: false })),
    dependencies: keys.length === 4 ? [{ predecessor: 'A', successor: 'B', kind: 'task_completed' }, { predecessor: 'A', successor: 'C', kind: 'task_completed' }, { predecessor: 'B', successor: 'D', kind: 'task_completed' }, { predecessor: 'C', successor: 'D', kind: 'task_completed' }] : [],
    milestones: [{ key: 'M1', title: 'Release', criteria: ['All artifacts pass'], taskKeys: keys }] };
}
export function unitTask(status: TaskStatus): Task {
  return TaskSchema.parse({ id: runtime.id(), createdAt: now, updatedAt: now, rowVersion: 1,
    projectId: runtime.id(), runId: runtime.id(), planId: runtime.id(), planVersionId: runtime.id(), taskRevision: 1,
    spec: snapshot(['A']).tasks[0], specHash: hash, status, reason: null,
    execution: { attemptId: runtime.id(), epoch: 1, leaseExpiresAt: later, reservationId: runtime.id(), resourceLockId: runtime.id() },
    quiescent: false, submission: { snapshotDigest: hash, artifactEvidenceIds: [runtime.id()] }, acceptanceId: status === 'COMPLETED' ? runtime.id() : null });
}
export function proofFor(task: Task): TransitionProof {
  return { quiescent: true, retryAuthorized: true, blockResolved: true, completionClaim: true,
    execution: { attemptId: runtime.id(), epoch: 1, leaseExpiresAt: later, reservationId: runtime.id(), resourceLockId: runtime.id() },
    acceptedAttemptId: task.execution?.attemptId ?? runtime.id(), submission: task.submission ?? { snapshotDigest: hash, artifactEvidenceIds: [runtime.id()] },
    acceptance: { id: runtime.id(), taskId: task.id, specHash: task.specHash, snapshotDigest: hash,
      artifactEvidenceIds: task.submission?.artifactEvidenceIds ?? [], checks: [{ checkId: 'test', passed: true, evidenceId: runtime.id() }], reviewerVerdict: null, recordedAt: now } };
}
export function fixture(t: TestContext, busyTimeout = 2000) {
  // Each test owns a new directory. Keep databases for inspection; never reset a
  // database to make a failing migration/recovery test pass.
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-1a-'));
  const path = join(directory, 'core.db');
  const db = openDatabase(path, busyTimeout); migrate(db);
  t.after(() => db.close());
  const uow = new SqliteUnitOfWork(db);
  const core = new Core(uow, runtime);
  return { directory, path, db, uow, core };
}
export function activeFixture(t: TestContext, keys = ['A', 'B', 'C', 'D']) {
  const f = fixture(t);
  const project = f.core.createProject({ name: 'Test', repositoryPath: 'D:\\temporary project' }, 'project');
  const plan = f.core.createPlan(project.id, 'Plan', 'plan');
  const v = f.core.createVersion(plan.id, null, snapshot(keys), 'v1');
  f.core.approveVersion(v.id, v.rowVersion, v.contentHash, 'test controller', 'approve');
  f.core.activateVersion(v.id, null, 'activate');
  return { ...f, project, plan, version: v };
}
export function complete(core: Core, task: Task): Task {
  const run = core.getRun(task.runId);
  const execution = { attemptId: runtime.id(), epoch: run.epoch, leaseExpiresAt: new Date(Date.now() + 60000).toISOString(), reservationId: runtime.id(), resourceLockId: runtime.id() };
  let current = core.transition(task.id, task.rowVersion, 'DISPATCHING', 'test dispatch fact', { execution }, runtime.id());
  current = core.transition(task.id, current.rowVersion, 'RUNNING', 'test receipt', { acceptedAttemptId: execution.attemptId }, runtime.id());
  const submission = { snapshotDigest: hash, artifactEvidenceIds: [runtime.id()] };
  current = core.transition(task.id, current.rowVersion, 'REVIEW', 'test completion claim', { completionClaim: true, submission }, runtime.id());
  return core.transition(task.id, current.rowVersion, 'COMPLETED', 'test acceptance', { quiescent: true, acceptance: {
    id: runtime.id(), taskId: task.id, specHash: task.specHash, ...submission,
    checks: [{ checkId: 'test', passed: true, evidenceId: runtime.id() }], reviewerVerdict: task.spec.reviewerRequired ? 'PASS' : null, recordedAt: runtime.now(),
  } }, runtime.id());
}
