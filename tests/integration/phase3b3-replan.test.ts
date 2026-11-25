import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

type RoleKey = 'pm' | 'planner' | 'builder' | 'reviewer';
const v2 = [
  { key: 'files' },
  { key: 'files2', deps: ['files'] },
  { key: 'files3', deps: ['files'] },
];

test('Batch B: repair exhaustion produces a Planner proposal, Safe Drain keeps UNKNOWN quarantined, and a new PlanVersion resumes on a released Worktree', { timeout: 300000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: v2, parallel: { maxConcurrentTasks: 2, peerDelayMs: 200, modesByTask: { files3: 'response-lost' } },
    repair: { maxRepairsPerTask: 1 }, reviewModeByTask: { files: 'changes_once', files2: 'always_changes', files3: 'pass' },
  });
  f.start();
  await f.waitIdle(() => {
    const tasks = f.core.tasks(f.version.id);
    const operations = f.kernel.store.atomic(tx => tx.list('external_operations'));
    return tasks.find(task => task.spec.key === 'files')!.status === 'COMPLETED' && tasks.find(task => task.spec.key === 'files2')!.status === 'BLOCKED' && operations.some(operation => operation.status === 'UNKNOWN');
  }, 200000);
  const before = f.core.tasks(f.version.id), failed = before.find(task => task.spec.key === 'files2')!, unknownTask = before.find(task => task.spec.key === 'files3')!;
  const done = before.find(task => task.spec.key === 'files')!;
  assert.equal(failed.status, 'BLOCKED'); assert.equal(unknownTask.status, 'DISPATCHING');
  const releasedTree = f.status().worktrees.find(tree => tree.taskKey === 'files')!, unknownTree = f.status().worktrees.find(tree => tree.taskKey === 'files3')!;
  assert.ok(releasedTree.commit && existsSync(releasedTree.path));
  assert.ok(existsSync(unknownTree.path));

  // The Planner may only create a DRAFT version. It can never approve or activate.
  const baseTask = before.find(task => task.spec.key === 'files2')!;
  const template = baseTask.spec;
  const specOf = (key: string) => ({ ...template, key, title: `Artifact ${key}`, expectedOutputs: [`${key}.json`] });
  const snapshot = { requirements: ['R1'], tasks: [specOf('files'), specOf('files3'), specOf('files4')], dependencies: [{ predecessor: 'files', successor: 'files4', kind: 'task_completed' as const }], milestones: [] };
  const { proposal, draft } = f.continuation.replanning.propose({
    anchorTaskId: baseTask.id, problem: 'files2 exhausted its approved repair budget', snapshot,
    changes: [{ kind: 'SCOPE', description: 'Keep the accepted files outcome and add files4' }], risks: ['files3 stays quarantined'],
    requiredApprovals: ['HUMAN_PLAN_APPROVAL'], preserveTaskKeys: ['files'],
  }, 'b3-propose');
  assert.equal(draft.status, 'DRAFT');
  assert.equal(f.core.getPlan(f.plan.id).activeVersionId, f.version.id, 'a proposal never becomes active');
  assert.equal(proposal.basePlanVersionId, f.version.id);
  assert.ok(proposal.reexecuteTaskKeys.includes('files'));
  assert.equal(proposal.preservedOutcomes[0]!.acceptanceId, done.acceptanceId);
  await assert.rejects(f.continuation.replanning.activate({ proposalId: proposal.proposalId, approvalEvidenceId: proposal.plannerEvidenceId }, 'b3-unauthorized'), /REPLAN_APPROVAL|Trusted human plan approval/);
  assert.equal(f.core.getPlan(f.plan.id).activeVersionId, f.version.id, 'an unapproved proposal cannot be activated');

  const approval = f.continuation.replanning.approvalEvidence(proposal.proposalId, 'owner', 'b3-plan-approval');
  const approvalRecords = f.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.evidenceType === 'PLAN_APPROVAL'));
  assert.equal(approvalRecords.length, 1, 'exactly one explicit human plan approval');
  const activation = await f.continuation.replanning.activate({
    proposalId: proposal.proposalId, approvalEvidenceId: approval.id,
    prepareRoles: (_version, tasks) => {
      const aliases = ['closure', ...tasks.map(task => `wt-${task.spec.key}`)];
      for (const role of ['pm', 'planner', 'builder', 'reviewer'] as RoleKey[]) {
        const previous = f.roles[role]!;
        const { id, rowVersion, createdAt, updatedAt, content_hash, ...config } = previous;
        void rowVersion; void createdAt; void updatedAt; void content_hash;
        f.registry.registerRoleContract({ ...config, role_version: previous.role_version + 1, previous_version_id: id, permission_scope: { ...config.permission_scope, task_ids: tasks.map(task => task.id), workspace_aliases: aliases } }, `b3-role-${role}-v3`);
      }
    },
  }, 'b3-activate');
  assert.equal(activation.versionId, draft.id);
  assert.ok(activation.drain.released.includes('files'), JSON.stringify(activation.drain));
  assert.ok(activation.drain.quarantined.some(item => item.taskKey === 'files3' && item.reason === 'UNKNOWN_OPERATION_QUARANTINED'), JSON.stringify(activation.drain.quarantined));
  assert.ok(activation.drain.quarantined.some(item => item.taskKey === 'files2'), JSON.stringify(activation.drain.quarantined));
  const v2After = f.core.tasks(f.version.id);
  assert.equal(v2After.find(task => task.spec.key === 'files')!.status, 'COMPLETED', 'an accepted old outcome stays historically accepted');
  assert.equal(v2After.find(task => task.spec.key === 'files2')!.status, 'CANCELLED');
  assert.equal(v2After.find(task => task.spec.key === 'files3')!.status, 'CANCELLED');
  assert.equal(f.core.getPlan(f.plan.id).activeVersionId, draft.id);
  assert.equal(existsSync(releasedTree.path), false, 'the released Worktree was removed');
  assert.ok(existsSync(unknownTree.path), 'the UNKNOWN Worktree is retained');
  const fences = f.db.prepare('SELECT identity,state FROM workspace_fences').all() as { identity: string; state: string }[];
  assert.notEqual(fences.find(row => row.identity === unknownTree.path.toLowerCase())?.state, 'RELEASED', 'UNKNOWN work keeps a conservative hold');

  // The new plan proceeds only where its resources are safe.
  await f.waitIdle(() => {
    const tasks = f.core.tasks(draft.id);
    return tasks.find(task => task.spec.key === 'files')!.status === 'COMPLETED' && tasks.find(task => task.spec.key === 'files4')!.status === 'COMPLETED' && tasks.find(task => task.spec.key === 'files3')!.status === 'BLOCKED';
  }, 200000);
  const v3 = f.core.tasks(draft.id), v3Files = v3.find(task => task.spec.key === 'files')!, v3Blocked = v3.find(task => task.spec.key === 'files3')!, v3Dependent = v3.find(task => task.spec.key === 'files4')!;
  assert.ok(v3Files.acceptanceId && v3Dependent.acceptanceId);
  assert.match(v3Blocked.reason ?? '', /WORKTREE/);
  const reallocated = f.status().worktrees.find(tree => tree.taskId === v3Files.id)!;
  assert.equal(reallocated.path, releasedTree.path, 'the released Worktree path was re-allocated');
  assert.notEqual(reallocated.branch, releasedTree.branch, 'the new plan owns a new branch history');
  assert.notEqual(reallocated.baseCommit, f.baseCommit, 'the new plan started from the integrated baseline');
  const blockedTree = f.status().worktrees.find(tree => tree.taskId === v3Blocked.id);
  assert.ok(!blockedTree || blockedTree.path === unknownTree.path);
  assert.equal(existsSync(unknownTree.path), true, 'the quarantined Worktree was never deleted');
  // Old evidence stays auditable and is never re-attributed to the new plan.
  assert.ok(f.kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.attemptId === releasedTree.attemptId && record.evidenceType === 'WORKTREE_RESULT').length) === 1);
  assert.notEqual(v3Files.acceptanceId, done.acceptanceId);
  assert.equal(f.core.tasks(f.version.id).find(task => task.spec.key === 'files')!.acceptanceId, done.acceptanceId);
  const decisions = f.continuation.coordination.decisions(f.project.id);
  assert.ok(decisions.some(decision => decision.decisionType === 'REQUEST_PLANNER_DIAGNOSIS' && decision.affectedTaskIds.includes(v3Blocked.id)), JSON.stringify(decisions.map(decision => decision.decisionType)));
  f.stop();
});
