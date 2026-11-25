import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupPhase4C3B, PHASE4C3B_REQUIREMENTS, MINI_TASK_TEST_STORE, MINI_TASK_TEST_COMMANDS, MINI_TASK_TEST_CLI, MINI_TASK_TEST_TAGS, MINI_TASK_TEST_EXPORT } from '../fixtures/phase4c3b-setup.js';
import type { PlanProposalGeneration } from '../../src/application/autonomy/plan-proposal.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const check = (source: string): string => 'pinned-test-v1-' + sha256(source);
const R = PHASE4C3B_REQUIREMENTS;

/** Deterministic stand-in for the model answer. It exercises the same proposal,
 * validation, approval and PlanVersion bridge; it is not reported as real planning. */
const INJECTED = {
  goal: 'Add tags with tag filtering and JSON export to the existing task manager CLI without regressing any existing behaviour.',
  requirements: [...R],
  tasks: [
    {
      key: 'core-model-store', title: 'Implement tag normalization in src/model.ts and harden src/store.ts',
      userValue: 'Tasks can be classified and filtered by tag without losing existing data',
      deliverables: ['tag-model', 'json-store'], scopePaths: ['src/model.ts', 'src/store.ts'],
      requirementIds: [R[4], R[6], R[7], R[8]], dependencies: [],
      acceptanceCriteria: ['protected store and tag model suites pass'], integrationImpact: 'Owns the model and storage surface used by every later Task',
      expectedOutputs: ['src/model.ts', 'src/store.ts'],
      requiredChecks: [check(MINI_TASK_TEST_STORE)], reviewerRequired: true,
    },
    {
      key: 'command-tagging', title: 'Implement tag attachment and combined status/tag filtering in src/commands.ts',
      userValue: 'Tasks can be added and filtered by tag from the command layer',
      deliverables: ['tag-commands'], scopePaths: ['src/commands.ts'],
      requirementIds: [R[0], R[1], R[2], R[3], R[5], R[8]], dependencies: ['core-model-store'],
      acceptanceCriteria: ['protected command and tag suites pass'], integrationImpact: 'Consumes the model and store read-only',
      expectedOutputs: ['src/commands.ts'],
      requiredChecks: [check(MINI_TASK_TEST_COMMANDS), check(MINI_TASK_TEST_TAGS)], reviewerRequired: true,
    },
    {
      key: 'export-cli', title: 'Implement JSON export in src/export.ts and wire tag filtering/export into src/cli.ts',
      userValue: 'Tasks can be exported safely to a new JSON file from the command line',
      deliverables: ['export-module', 'cli-export'], scopePaths: ['src/export.ts', 'src/cli.ts'],
      requirementIds: [R[1], R[2], R[3], R[5], R[6], R[7], R[9], R[10], R[11]], dependencies: ['command-tagging'],
      acceptanceCriteria: ['protected CLI and export suites pass'], integrationImpact: 'Final user-facing surface; owns the remaining source files',
      expectedOutputs: ['src/export.ts', 'src/cli.ts'],
      requiredChecks: [check(MINI_TASK_TEST_CLI), check(MINI_TASK_TEST_EXPORT)], reviewerRequired: true,
    },
  ],
};

test('the model proposal bridge records a DRAFT, requires trusted approval and activates a derived PlanVersion', { timeout: 60000 }, async t => {
  const generation: PlanProposalGeneration = { text: JSON.stringify(INJECTED), provider: 'injected-test', model: 'not-a-real-model', usage: null, usageSource: 'UNAVAILABLE' };
  const setup = await setupPhase4C3B({ generate: async () => generation, actor: 'trusted-test-approver' });
  t.after(() => setup.close());
  assert.deepEqual(setup.taskKeys, ['core-model-store', 'command-tagging', 'export-cli']);
  assert.equal(setup.version.status, 'APPROVED');
  assert.equal(setup.planning.revisions, 0);
  assert.equal(setup.planning.warnings.length, 0);
  assert.match(setup.planning.approvalActor, /^human:[0-9a-f-]{36}$/);
  assert.deepEqual(setup.worktrees.expectedPathsByTask['core-model-store'], ['src/model.ts', 'src/store.ts']);
  assert.deepEqual(setup.worktrees.expectedPathsByTask['export-cli'], ['src/export.ts', 'src/cli.ts']);
  const contract = setup.contract as { inScope: string[]; finalAcceptanceCriteria: string[] };
  assert.deepEqual(contract.finalAcceptanceCriteria, ['RUN_TESTS']);
  const coverage = setup.coverage as { criteria: { criterion: string; taskKeys: string[] }[] };
  assert.deepEqual(coverage.criteria.map(item => item.criterion), ['RUN_TESTS', 'INTEGRATION_MERGE']);
  assert.deepEqual(coverage.criteria[0]!.taskKeys, ['core-model-store', 'command-tagging', 'export-cli']);
});
