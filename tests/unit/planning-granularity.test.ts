import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPlanGranularity } from '../../src/application/autonomy/planning.js';
import { ContinuationConfigSchema, clampInvocationDeadline } from '../../src/application/autonomy/continuation.js';

const task = (key: string, overrides: Record<string, unknown> = {}) => ({
  key, title: `Deliver ${key}`, userValue: `User can use ${key}`, deliverables: [`${key}-capability`],
  scopePaths: [`src/${key}.ts`], requirementIds: ['R1'], dependencies: [], acceptanceCriteria: [`${key} verified`],
  integrationImpact: 'Contributes its own files only', expectedOutputs: [`src/${key}.ts`], requiredChecks: [`${key}-check`], reviewerRequired: true,
  ...overrides,
});

test('a small delivery-shaped plan passes without warnings', () => {
  const review = reviewPlanGranularity({ goal: 'Deliver two capabilities', requirements: ['R1'], tasks: [task('store'), task('cli', { dependencies: ['store'], scopePaths: ['src/cli.ts'], expectedOutputs: ['src/cli.ts'] })] });
  assert.equal(review.ok, true);
  assert.equal(review.taskCount, 2);
  assert.deepEqual(review.violations, []);
  assert.deepEqual(review.coveredRequirements, ['R1']);
});

test('a mechanical step split is rejected instead of becoming its own Task', () => {
  const review = reviewPlanGranularity({
    goal: 'Deliver one capability', requirements: ['R1'],
    tasks: [task('store', { scopePaths: ['src/store.ts', 'src/model.ts'], expectedOutputs: ['src/store.ts', 'src/model.ts'] }),
      task('rename', { dependencies: ['store'], scopePaths: ['src/store.ts'], deliverables: ['tidy'], expectedOutputs: ['src/store.ts'], requiredChecks: ['store-check'] })],
  });
  assert.equal(review.ok, false);
  assert.ok(review.violations.some(violation => violation.startsWith('OVERLAPPING_DELIVERABLES')) || review.violations.some(violation => violation.startsWith('MECHANICAL_STEP')));
});

test('duplicate deliverables, uncovered requirements, unknown dependencies and cycles are rejected', () => {
  const duplicate = reviewPlanGranularity({ goal: 'g', requirements: ['R1'], tasks: [task('a'), task('b', { expectedOutputs: ['src/a.ts'], dependencies: ['a'] })] });
  assert.ok(duplicate.violations.some(violation => violation.startsWith('OVERLAPPING_DELIVERABLES')));
  const uncovered = reviewPlanGranularity({ goal: 'g', requirements: ['R1', 'R2'], tasks: [task('a')] });
  assert.ok(uncovered.violations.includes('UNCOVERED_REQUIREMENT:R2'));
  const unknown = reviewPlanGranularity({ goal: 'g', requirements: ['R1'], tasks: [task('a', { dependencies: ['ghost'] })] });
  assert.ok(unknown.violations.includes('UNKNOWN_DEPENDENCY:a->ghost'));
  const cycle = reviewPlanGranularity({ goal: 'g', requirements: ['R1'], tasks: [task('a', { dependencies: ['b'] }), task('b', { dependencies: ['a'] })] });
  assert.ok(cycle.violations.includes('DEPENDENCY_CYCLE'));
});

test('an over-split plan is rejected and serial same-scope tasks are flagged for merging', () => {
  const many = reviewPlanGranularity({ goal: 'g', requirements: ['R1'], tasks: Array.from({ length: 9 }, (_, index) => task(`t${index}`)) }, { maxTasks: 8 });
  assert.ok(many.violations.some(violation => violation.startsWith('TOO_MANY_TASKS')));
  const merge = reviewPlanGranularity({ goal: 'g', requirements: ['R1'], tasks: [task('a'), task('b', { dependencies: ['a'], scopePaths: ['src/a.ts'], expectedOutputs: ['src/b.ts'] })] });
  assert.ok(merge.warnings.includes('MERGE_CANDIDATE:a/b'));
});

test('file count is a complexity hint, never a hard reason to split a deliverable', () => {
  const review = reviewPlanGranularity({
    goal: 'Deliver one multi-file capability', requirements: ['R1'],
    tasks: [task('bundle', { scopePaths: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'], expectedOutputs: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'] })],
  }, { maxExpectedOutputsPerTask: 2 });
  assert.equal(review.ok, true, review.violations.join('; '));
  assert.ok(review.warnings.includes('COMPLEXITY_HINT:bundle:4>2'));
});

test('planning defaults to the historical per-task path and only replans from generation 2', () => {
  const config = ContinuationConfigSchema.parse({
    projectId: '00000000-0000-4000-8000-000000000001', planId: '00000000-0000-4000-8000-000000000002', workspaceAlias: 'closure',
    roles: { pm: { contractId: '00000000-0000-4000-8000-000000000003', budgetAccountId: '00000000-0000-4000-8000-000000000004' }, planner: { contractId: '00000000-0000-4000-8000-000000000005', budgetAccountId: '00000000-0000-4000-8000-000000000006' }, builder: { contractId: '00000000-0000-4000-8000-000000000007', budgetAccountId: '00000000-0000-4000-8000-000000000008' }, reviewer: { contractId: '00000000-0000-4000-8000-000000000009', budgetAccountId: '00000000-0000-4000-8000-00000000000a' } },
  });
  assert.equal(config.planning.mode, 'PER_TASK');
  assert.equal(config.planning.replanFromGeneration, 2);
  assert.equal(ContinuationConfigSchema.parse({ ...config, planning: { mode: 'APPROVED_PLAN_REUSE' } }).planning.mode, 'APPROVED_PLAN_REUSE');
});

test('a fresh replan deadline is bounded by the current context package, not a previous generation', () => {
  const now = '2026-11-12T10:00:00.000Z';
  // The package has a five-minute lifetime; a fifteen-minute handoff TTL must not
  // outlive it, which is the exact 4D INVOCATION_DEADLINE defect.
  assert.equal(clampInvocationDeadline(now, 900000, '2026-11-12T10:05:00.000Z'), '2026-11-12T10:04:59.000Z');
  assert.equal(clampInvocationDeadline(now, 120000, '2026-11-12T10:05:00.000Z'), '2026-11-12T10:02:00.000Z');
});
