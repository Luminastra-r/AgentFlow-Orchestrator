import { z } from 'zod';
import { Id, Key, Text } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import { PlanProposalSchema, TaskGranularityPolicySchema, reviewPlanGranularity, type GranularityReview, type PlanProposal } from './planning.js';

/** One protected check the Host is willing to run. The Planner may only assign
 * these opaque ids; it never names a test file or a command of its own. */
export const ApprovedCheckSchema = z.strictObject({
  checkId: Key,
  testPath: Text,
  requirements: z.array(Text).min(1),
  description: Text,
});
export type ApprovedCheck = z.infer<typeof ApprovedCheckSchema>;

/** Everything the Planner is allowed to see. Source and test bytes are the
 * approved repository baseline; the Planner cannot read anything else. */
export const PlanProposalRequestSchema = z.strictObject({
  projectId: Id,
  goal: Text,
  requirements: z.array(Text).min(1).max(64),
  writablePaths: z.array(Text).min(1).max(64),
  checks: z.array(ApprovedCheckSchema).min(1).max(32),
  sourceFiles: z.array(z.strictObject({ path: Text, content: Text })).max(64),
  testFiles: z.array(z.strictObject({ path: Text, content: Text })).max(32),
  policy: TaskGranularityPolicySchema.default({ minTasks: 1, maxTasks: 8, rejectOverlappingDeliverables: true, maxExpectedOutputsPerTask: 5 }),
  maxRevisions: z.number().int().min(0).max(3).default(1),
});
export type PlanProposalRequest = z.infer<typeof PlanProposalRequestSchema>;

export interface PlanProposalGeneration {
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedTokens: number } | null;
  readonly usageSource: 'PROVIDER_RESPONSE' | 'UNAVAILABLE';
}

export interface PlanProposalReview {
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly warnings: readonly string[];
  readonly granularity: GranularityReview;
}

export const PlanProposalRecordSchema = z.strictObject({
  proposalId: Id,
  projectId: Id,
  goal: Text,
  requirements: z.array(Text),
  writablePaths: z.array(Text),
  proposalHash: Text,
  proposal: PlanProposalSchema,
  review: z.strictObject({ ok: z.boolean(), violations: z.array(Text), warnings: z.array(Text), coveredRequirements: z.array(Text) }),
  revisions: z.number().int().min(0),
  attempts: z.array(z.strictObject({ attempt: z.number().int().min(0), promptHash: Text, answerHash: Text, errors: z.array(Text) })),
  model: z.strictObject({ provider: Text, model: Text, usageSource: Text, usage: z.strictObject({ inputTokens: z.number(), outputTokens: z.number(), cachedTokens: z.number() }).nullable() }),
  approvalStatus: z.literal('DRAFT_REQUIRES_TRUSTED_APPROVAL'),
});
export type PlanProposalRecord = z.infer<typeof PlanProposalRecordSchema>;

export const PlanApprovalRecordSchema = z.strictObject({
  approvalId: Id,
  proposalId: Id,
  projectId: Id,
  proposalHash: Text,
  decision: z.literal('APPROVE'),
  actor: Text,
  note: Text,
  humanIntervention: z.literal(true),
  recordedAt: Text,
});
export type PlanApprovalRecord = z.infer<typeof PlanApprovalRecordSchema>;

const requirementPathList = (values: readonly string[]): string => [...new Set(values)].sort().join(' | ');

/** Deterministic scope review on top of reviewPlanGranularity. It never adds or
 * merges Tasks; it only rejects proposals that exceed the approved surface. */
export function reviewProposalScope(proposal: PlanProposal, request: PlanProposalRequest): PlanProposalReview {
  const granularity = reviewPlanGranularity(proposal, request.policy);
  const violations = [...granularity.violations];
  const writable = new Set(request.writablePaths);
  const approvedChecks = new Map(request.checks.map(check => [check.checkId, check]));
  const requirementSet = new Set(request.requirements);
  const assignedChecks = new Map<string, string>();
  for (const task of proposal.tasks) {
    for (const path of [...task.scopePaths, ...task.expectedOutputs]) if (!writable.has(path)) violations.push(`UNAPPROVED_PATH:${task.key}:${path}`);
    for (const requirement of task.requirementIds) if (!requirementSet.has(requirement)) violations.push(`UNKNOWN_REQUIREMENT:${task.key}:${requirement.slice(0, 60)}`);
    for (const checkId of task.requiredChecks) {
      if (!approvedChecks.has(checkId)) { violations.push(`UNAPPROVED_CHECK:${task.key}:${checkId}`); continue; }
      const owner = assignedChecks.get(checkId);
      if (owner && owner !== task.key) violations.push(`CHECK_ASSIGNED_TWICE:${checkId}:${owner}/${task.key}`);
      assignedChecks.set(checkId, task.key);
    }
    if (!task.expectedOutputs.length) violations.push(`NO_DELIVERABLE:${task.key}`);
  }
  for (const requirement of request.requirements) if (!granularity.coveredRequirements.includes(requirement)) violations.push(`UNCOVERED_REQUIREMENT:${requirement.slice(0, 60)}`);
  for (const check of request.checks) if (!assignedChecks.has(check.checkId)) violations.push(`UNASSIGNED_CHECK:${check.checkId}`);
  return { ok: violations.length === 0, violations: [...new Set(violations)], warnings: granularity.warnings, granularity };
}

/** Extract one JSON object from a model answer. Markdown fences and prose are
 * tolerated; anything else is rejected without guessing. */
export function parsePlanProposalText(text: string): PlanProposal | string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return 'No JSON object found in the Planner answer';
  let parsed: unknown;
  try { parsed = JSON.parse(body.slice(start, end + 1)); }
  catch (error) { return `Planner answer is not valid JSON: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown'}`; }
  const result = PlanProposalSchema.safeParse(parsed);
  if (!result.success) return `Planner JSON does not match the proposal contract: ${result.error.issues.slice(0, 6).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`;
  return result.data;
}

/** The fixed Planner prompt. It states the output contract and the approved
 * surface; it never supplies a pre-written Task DAG. */
export function buildPlanProposalPrompt(request: PlanProposalRequest): string {
  const checks = request.checks.map(check => ({ checkId: check.checkId, testPath: check.testPath, requirements: check.requirements, description: check.description }));
  const payload = {
    task: 'Produce one engineering Plan Proposal as a single JSON object.',
    response_contract: {
      goal: 'string',
      requirements: 'array of the exact requirement strings below, unchanged',
      tasks: [{
        key: 'lowercase-kebab-case unique key',
        title: 'concrete implementation instruction naming the files to change',
        userValue: 'the capability the user gains when this Task is accepted',
        deliverables: 'array of short deliverable names (implementation units, never read/edit/test steps)',
        scopePaths: 'array of files from writablePaths this Task owns',
        requirementIds: 'array of exact requirement strings covered by this Task',
        dependencies: 'array of task keys that must be accepted first',
        acceptanceCriteria: 'array of observable acceptance conditions',
        integrationImpact: 'what later Tasks or the integrated tree depend on',
        expectedOutputs: 'array of files from writablePaths this Task writes; never shared with another Task',
        requiredChecks: 'array of approved check ids; each approved check must be assigned to exactly one Task',
        reviewerRequired: 'boolean, usually true',
      }],
    },
    rules: [
      'A Task is a deliverable with independent acceptance value. Reading files, editing a function, or running a test is work inside a Task, never its own Task.',
      'Cover every requirement at least once using the exact strings.',
      'Assign every approved check exactly once to the Task that implements what it verifies.',
      'Every Task must own at least one approved check id, and a check belongs to exactly one Task. Never create more Tasks than there are approved check ids: with N approved checks the proposal may contain at most N Tasks.',
      'Every array field of a Task (deliverables, scopePaths, requirementIds, acceptanceCriteria, expectedOutputs, requiredChecks) must contain at least one item. Empty arrays are rejected by the deterministic reviewer.',
      'expectedOutputs must not overlap between Tasks. If two Tasks would always edit the same file, merge them.',
      `File count is only a complexity hint (about ${request.policy.maxExpectedOutputsPerTask} per Task). Never split a Task solely because it writes more files; split only for independent user value, an independent acceptance boundary, legal parallelism, or a real architecture boundary.`,
      'Dependencies must form an acyclic graph. Independent Tasks may run in parallel; dependent Tasks run in order.',
      `Use between ${request.policy.minTasks} and ${request.policy.maxTasks} Tasks. Do not add empty Tasks to increase the count.`,
      'Only propose paths from writablePaths. Tests, package metadata and infrastructure files are protected and read-only.',
      'The tests are the acceptance contract. Keep every already passing behaviour passing.',
      'Return JSON only. No markdown fences, no commentary.',
    ],
    project_goal: request.goal,
    requirements: request.requirements,
    writable_paths: request.writablePaths,
    approved_checks: checks,
    approved_check_ids: requirementPathList(request.checks.map(check => check.checkId)),
    repository: request.sourceFiles,
    protected_tests: request.testFiles,
  };
  return JSON.stringify(payload, null, 2);
}

export interface PlanProposalDeps {
  readonly kernel: ExecutionKernel;
  readonly generate: (prompt: string) => Promise<PlanProposalGeneration>;
}

/** Real-model Plan Proposal generation with bounded deterministic revision.
 * The result is a durable receipt plus an untrusted proposal; it never creates,
 * approves or activates a PlanVersion. */
export class PlanProposalService {
  constructor(private readonly deps: PlanProposalDeps) { }

  async propose(raw: unknown, key: string): Promise<PlanProposalRecord> {
    const request = PlanProposalRequestSchema.parse(raw);
    const attempts: { attempt: number; promptHash: string; answerHash: string; errors: readonly string[] }[] = [];
    let lastViolations: readonly string[] = [];
    let generation: PlanProposalGeneration | null = null;
    for (let attempt = 0; attempt <= request.maxRevisions; attempt++) {
      const prompt = attempt === 0 ? buildPlanProposalPrompt(request) : revisionPrompt(request, lastViolations);
      generation = await this.deps.generate(prompt);
      if (!generation.text || !generation.text.trim()) {
        lastViolations = ['EMPTY_MODEL_ANSWER'];
        attempts.push({ attempt, promptHash: this.deps.kernel.runtime.hash(prompt), answerHash: this.deps.kernel.runtime.hash(generation.text ?? ''), errors: lastViolations });
        continue;
      }
      const parsed = parsePlanProposalText(generation.text);
      if (typeof parsed === 'string') {
        lastViolations = [parsed];
        attempts.push({ attempt, promptHash: this.deps.kernel.runtime.hash(prompt), answerHash: this.deps.kernel.runtime.hash(generation.text), errors: lastViolations });
        continue;
      }
      const review = reviewProposalScope(parsed, request);
      attempts.push({ attempt, promptHash: this.deps.kernel.runtime.hash(prompt), answerHash: this.deps.kernel.runtime.hash(generation.text), errors: review.violations });
      if (!review.ok) { lastViolations = review.violations; continue; }
      return this.record(request, parsed, review, attempts, generation, key);
    }
    const rejected = this.deps.kernel.command('plan-proposal-rejected', `${key}/rejected`, { projectId: request.projectId }, z.record(z.string(), z.unknown()), () => ({
      projectId: request.projectId, goal: request.goal, violations: lastViolations.slice(0, 64),
      revisions: attempts.length - 1, model: generation ? { provider: generation.provider, model: generation.model } : null,
    }));
    void rejected;
    ensure(false, 'PLAN_PROPOSAL_INVALID', `Planner proposal failed deterministic review after ${attempts.length} attempt(s): ${lastViolations.slice(0, 6).join('; ')}`);
  }

  private record(request: PlanProposalRequest, proposal: PlanProposal, review: PlanProposalReview, attempts: readonly { attempt: number; promptHash: string; answerHash: string; errors: readonly string[] }[], generation: PlanProposalGeneration, key: string): PlanProposalRecord {
    const proposalHash = this.deps.kernel.runtime.hash(proposal);
    const record = PlanProposalRecordSchema.parse({
      proposalId: this.deps.kernel.runtime.id(), projectId: request.projectId, goal: request.goal,
      requirements: request.requirements, writablePaths: request.writablePaths, proposalHash, proposal,
      review: { ok: review.ok, violations: review.violations, warnings: review.warnings, coveredRequirements: review.granularity.coveredRequirements },
      revisions: attempts.length - 1, attempts,
      model: { provider: generation.provider, model: generation.model, usageSource: generation.usageSource, usage: generation.usage },
      approvalStatus: 'DRAFT_REQUIRES_TRUSTED_APPROVAL',
    });
    this.deps.kernel.command('plan-proposal', key, { proposalHash, projectId: request.projectId }, PlanProposalRecordSchema, () => record);
    return record;
  }
}

function revisionPrompt(request: PlanProposalRequest, violations: readonly string[]): string {
  return `${buildPlanProposalPrompt(request)}

The previous answer was rejected by deterministic review with these violations:
${violations.slice(0, 24).map(violation => `- ${violation}`).join('\n')}

Return a corrected JSON object only. Do not explain the correction.`;
}

/** Recorded by the trusted Host/operator, never by the Planner model. The
 * existing PlanVersion approval command remains the only path to activation. */
export function recordPlanProposalApproval(deps: { kernel: ExecutionKernel }, input: { proposalKey: string; actor: string; note: string }, key: string): PlanApprovalRecord {
  const row = deps.kernel.store.atomic(tx => tx.repositories.receipts.get(input.proposalKey));
  ensure(row, 'PLAN_APPROVAL_SCOPE', 'Plan Proposal record does not exist');
  const proposal = PlanProposalRecordSchema.parse(row.result);
  const approval = PlanApprovalRecordSchema.parse({
    approvalId: deps.kernel.runtime.id(), proposalId: proposal.proposalId, projectId: proposal.projectId,
    proposalHash: proposal.proposalHash, decision: 'APPROVE', actor: input.actor, note: input.note,
    humanIntervention: true, recordedAt: deps.kernel.runtime.now(),
  });
  deps.kernel.command('plan-approval', key, { proposalHash: proposal.proposalHash, approvalId: approval.approvalId }, PlanApprovalRecordSchema, () => approval);
  return approval;
}

/** Fails closed unless a trusted human approval exists for this exact proposal. */
export function assertPlanProposalApproved(deps: { kernel: ExecutionKernel }, proposalKey: string, approvalKey: string): { proposal: PlanProposal; proposalHash: string; approval: PlanApprovalRecord } {
  const proposalRow = deps.kernel.store.atomic(tx => tx.repositories.receipts.get(proposalKey));
  const approvalRow = deps.kernel.store.atomic(tx => tx.repositories.receipts.get(approvalKey));
  ensure(proposalRow && approvalRow, 'PLAN_APPROVAL_REQUIRED', 'Trusted human Plan approval is required');
  const proposal = PlanProposalRecordSchema.parse(proposalRow!.result), approval = PlanApprovalRecordSchema.parse(approvalRow!.result);
  ensure(approval.proposalId === proposal.proposalId && approval.proposalHash === proposal.proposalHash && approval.decision === 'APPROVE' && approval.humanIntervention === true, 'PLAN_APPROVAL_STALE', 'Approval does not bind this exact proposal');
  return { proposal: proposal.proposal, proposalHash: proposal.proposalHash, approval };
}
