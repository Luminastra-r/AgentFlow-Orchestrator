import test from 'node:test';
import assert from 'node:assert/strict';
import { executionFixture } from '../fixtures/execution-helpers.js';
import { PlanProposalService, assertPlanProposalApproved, recordPlanProposalApproval, reviewProposalScope, parsePlanProposalText, type PlanProposalGeneration, type PlanProposalRequest } from '../../src/application/autonomy/plan-proposal.js';

const REQUIREMENTS = ['R1 Add a tag to a task.', 'R2 Filter tasks by tag.', 'R3 Export tasks to JSON.'] as const;
const TASK = (overrides: Record<string, unknown> = {}) => ({
  key: 'core', title: 'Implement tags in src/model.ts and src/commands.ts',
  userValue: 'A user can classify tasks', deliverables: ['tag-model'], scopePaths: ['src/model.ts', 'src/commands.ts'],
  requirementIds: [REQUIREMENTS[0], REQUIREMENTS[1]], dependencies: [],
  acceptanceCriteria: ['protected tag suite passes'], integrationImpact: 'CLI reads the same model',
  expectedOutputs: ['src/model.ts', 'src/commands.ts'], requiredChecks: ['pinned-test-v1-' + 'a'.repeat(64)], reviewerRequired: true,
  ...overrides,
});
const PROPOSAL = {
  goal: 'Add tags and export to the task CLI',
  requirements: [...REQUIREMENTS],
  tasks: [
    TASK(),
    TASK({
      key: 'export', title: 'Implement JSON export in src/cli.ts', userValue: 'A user can export their tasks',
      deliverables: ['export-command'], scopePaths: ['src/cli.ts'], requirementIds: [REQUIREMENTS[2]], dependencies: ['core'],
      expectedOutputs: ['src/cli.ts'], requiredChecks: ['pinned-test-v1-' + 'b'.repeat(64)],
      integrationImpact: 'Consumes the tag model read-only',
    }),
  ],
};
const REQUEST: PlanProposalRequest = {
  projectId: '11111111-1111-4111-8111-111111111111', goal: 'Add tags and export to the task CLI', requirements: [...REQUIREMENTS],
  writablePaths: ['src/model.ts', 'src/commands.ts', 'src/cli.ts'],
  checks: [
    { checkId: 'pinned-test-v1-' + 'a'.repeat(64), testPath: 'tests/tags.test.ts', requirements: [REQUIREMENTS[0], REQUIREMENTS[1]], description: 'tag tests' },
    { checkId: 'pinned-test-v1-' + 'b'.repeat(64), testPath: 'tests/export.test.ts', requirements: [REQUIREMENTS[2]], description: 'export tests' },
  ],
  sourceFiles: [{ path: 'src/model.ts', content: 'export {};' }], testFiles: [{ path: 'tests/tags.test.ts', content: '// protected' }],
  policy: { minTasks: 1, maxTasks: 8, rejectOverlappingDeliverables: true, maxExpectedOutputsPerTask: 5 }, maxRevisions: 1,
};
const generation = (text: string): PlanProposalGeneration => ({ text, provider: 'modelscope', model: 'Qwen/Qwen3.8-27B', usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0 }, usageSource: 'PROVIDER_RESPONSE' });

test('a valid model proposal passes scope review, is recorded as DRAFT and requires a trusted approval', async t => {
  const f = executionFixture(t, { limit: 10000000 });
  const service = new PlanProposalService({ kernel: f.kernel, generate: async () => generation(JSON.stringify(PROPOSAL)) });
  const record = await service.propose(REQUEST, 'auto/plan-proposal/valid');
  assert.equal(record.review.ok, true, record.review.violations.join('; '));
  assert.equal(record.revisions, 0);
  assert.equal(record.approvalStatus, 'DRAFT_REQUIRES_TRUSTED_APPROVAL');
  assert.equal(record.model.provider, 'modelscope');
  assert.throws(() => assertPlanProposalApproved({ kernel: f.kernel }, 'auto/plan-proposal/valid', 'auto/plan-approval/missing'), /Trusted human Plan approval|PLAN_APPROVAL_REQUIRED/i);
  const approval = recordPlanProposalApproval({ kernel: f.kernel }, { proposalKey: 'auto/plan-proposal/valid', actor: 'phase4c3b-test-operator', note: 'explicit human approval for the controlled run' }, 'auto/plan-approval/valid');
  assert.equal(approval.humanIntervention, true);
  const approved = assertPlanProposalApproved({ kernel: f.kernel }, 'auto/plan-proposal/valid', 'auto/plan-approval/valid');
  assert.equal(approved.proposalHash, record.proposalHash);
  // A forged approval for another proposal must fail closed.
  await service.propose({ ...REQUEST, goal: 'Another goal' }, 'auto/plan-proposal/other');
  assert.throws(() => assertPlanProposalApproved({ kernel: f.kernel }, 'auto/plan-proposal/other', 'auto/plan-approval/valid'), /PLAN_APPROVAL_STALE|does not bind/i);
});

test('an out-of-scope first answer triggers exactly one bounded revision with concrete violations', async t => {
  const f = executionFixture(t, { limit: 10000000 });
  const prompts: string[] = [];
  const bad = JSON.parse(JSON.stringify(PROPOSAL)) as typeof PROPOSAL;
  bad.tasks[0]!.scopePaths = ['src/model.ts', 'tests/tags.test.ts'];
  bad.tasks[0]!.expectedOutputs = ['src/model.ts', 'tests/tags.test.ts'];
  const service = new PlanProposalService({ kernel: f.kernel, generate: async prompt => { prompts.push(prompt); return generation(prompts.length === 1 ? JSON.stringify(bad) : JSON.stringify(PROPOSAL)); } });
  const record = await service.propose({ ...REQUEST, maxRevisions: 1 }, 'auto/plan-proposal/revised');
  assert.equal(record.revisions, 1);
  assert.equal(record.review.ok, true);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /UNAPPROVED_PATH/);
});

test('a proposal that never satisfies deterministic review is rejected and never approved', async t => {
  const f = executionFixture(t, { limit: 10000000 });
  const bad = JSON.parse(JSON.stringify(PROPOSAL)) as typeof PROPOSAL;
  bad.tasks[0]!.requiredChecks = ['pinned-test-v1-' + 'c'.repeat(64)];
  const service = new PlanProposalService({ kernel: f.kernel, generate: async () => generation(JSON.stringify(bad)) });
  await assert.rejects(service.propose({ ...REQUEST, maxRevisions: 0 }, 'auto/plan-proposal/invalid'), /failed deterministic review|PLAN_PROPOSAL_INVALID/);
  const rejected = f.kernel.store.atomic(tx => tx.repositories.receipts.get('auto/plan-proposal/invalid/rejected'));
  assert.ok(rejected);
  assert.throws(() => recordPlanProposalApproval({ kernel: f.kernel }, { proposalKey: 'auto/plan-proposal/invalid', actor: 'operator', note: 'no' }, 'auto/plan-approval/invalid'), /Plan Proposal record|PLAN_APPROVAL_SCOPE/);
});

test('deterministic scope review rejects unapproved checks, uncovered requirements and duplicate check ownership', () => {
  const base = reviewProposalScope(PROPOSAL, REQUEST);
  assert.equal(base.ok, true, base.violations.join('; '));
  const duplicate = JSON.parse(JSON.stringify(PROPOSAL)) as typeof PROPOSAL;
  duplicate.tasks[1]!.requiredChecks = [...duplicate.tasks[0]!.requiredChecks];
  assert.ok(reviewProposalScope(duplicate, REQUEST).violations.includes('UNASSIGNED_CHECK:pinned-test-v1-' + 'b'.repeat(64)));
  const missing = JSON.parse(JSON.stringify(PROPOSAL)) as typeof PROPOSAL;
  missing.tasks[1]!.requirementIds = [REQUIREMENTS[0]];
  const violations = reviewProposalScope(missing, REQUEST).violations;
  assert.ok(violations.some(v => v.startsWith('UNCOVERED_REQUIREMENT')));
  const extra = JSON.parse(JSON.stringify(PROPOSAL)) as typeof PROPOSAL;
  extra.tasks[0]!.scopePaths = ['src/model.ts', 'package.json'];
  assert.ok(reviewProposalScope(extra, REQUEST).violations.includes('UNAPPROVED_PATH:core:package.json'));
});

test('the proposal parser accepts a fenced object and rejects prose-only answers', () => {
  const parsed = parsePlanProposalText('Here is the plan:\n```json\n' + JSON.stringify(PROPOSAL) + '\n```');
  assert.equal(typeof parsed, 'object');
  assert.equal(parsePlanProposalText('I cannot help with that.'), 'No JSON object found in the Planner answer');
  assert.equal(typeof parsePlanProposalText(JSON.stringify(PROPOSAL)), 'object');
});
