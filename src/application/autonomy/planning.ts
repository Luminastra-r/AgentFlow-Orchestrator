import { z } from 'zod';
import { Key, Text } from '../../domain/models.js';

/** A Task is an engineering deliverable with independent acceptance value; a
 * Step is work inside it. This policy rejects the mechanical "one model call
 * per tiny step" split without imposing a new scheduling engine. */
export const TaskGranularityPolicySchema = z.strictObject({
  minTasks: z.number().int().min(1).max(20).default(1),
  maxTasks: z.number().int().min(1).max(20).default(8),
  /** Two Tasks that always rewrite the same files have no independent value. */
  rejectOverlappingDeliverables: z.boolean().default(true),
  /** A Task is executed inside one bounded Builder session. Splitting above
   * this file count keeps that session able to finish its edits before the
   * model turn budget ends; it is an execution bound, not a business limit. */
  maxExpectedOutputsPerTask: z.number().int().min(1).max(20).default(5),
});
export type TaskGranularityPolicy = z.infer<typeof TaskGranularityPolicySchema>;

export const PlanTaskProposalSchema = z.strictObject({
  key: Key,
  title: Text,
  userValue: Text,
  deliverables: z.array(Text).min(1),
  scopePaths: z.array(Text).min(1),
  requirementIds: z.array(Text).min(1),
  dependencies: z.array(Key),
  acceptanceCriteria: z.array(Text).min(1),
  integrationImpact: Text,
  expectedOutputs: z.array(Text).min(1),
  requiredChecks: z.array(Key).min(1),
  reviewerRequired: z.boolean().default(true),
});
export type PlanTaskProposal = z.infer<typeof PlanTaskProposalSchema>;

export const PlanProposalSchema = z.strictObject({
  goal: Text,
  requirements: z.array(Text).min(1),
  tasks: z.array(PlanTaskProposalSchema).min(1).max(20),
});
export type PlanProposal = z.infer<typeof PlanProposalSchema>;

export interface GranularityReview {
  readonly ok: boolean;
  readonly taskCount: number;
  readonly violations: readonly string[];
  readonly warnings: readonly string[];
  readonly coveredRequirements: readonly string[];
}

const inside = (child: readonly string[], parent: readonly string[]): boolean =>
  child.every(path => parent.some(root => path === root || path.startsWith(`${root.replace(/\/+$/, '')}/`)));

/** Deterministic review of a Planner proposal. It only rejects splits that
 * clearly have no independent delivery value; it never decides engineering
 * design and never adds a Task of its own. */
export function reviewPlanGranularity(input: unknown, policy: z.input<typeof TaskGranularityPolicySchema> = {}): GranularityReview {
  const proposal = PlanProposalSchema.parse(input), limits = TaskGranularityPolicySchema.parse(policy);
  const violations: string[] = [], warnings: string[] = [];
  const tasks = proposal.tasks;
  if (tasks.length < limits.minTasks) violations.push(`TOO_FEW_TASKS:${tasks.length}<${limits.minTasks}`);
  if (tasks.length > limits.maxTasks) violations.push(`TOO_MANY_TASKS:${tasks.length}>${limits.maxTasks}`);
  const keys = new Set<string>();
  for (const task of tasks) {
    if (keys.has(task.key)) violations.push(`DUPLICATE_TASK_KEY:${task.key}`);
    keys.add(task.key);
  }
  for (const task of tasks) for (const dependency of task.dependencies) if (!keys.has(dependency)) violations.push(`UNKNOWN_DEPENDENCY:${task.key}->${dependency}`);
  // Cycle detection over the proposed edges.
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (key: string): boolean => {
    if (visiting.has(key)) return true;
    if (visited.has(key)) return false;
    visiting.add(key);
    const node = tasks.find(task => task.key === key);
    const cycle = node ? node.dependencies.some(dependency => visit(dependency)) : false;
    visiting.delete(key); visited.add(key);
    return cycle;
  };
  if (tasks.some(task => visit(task.key))) violations.push('DEPENDENCY_CYCLE');
  if (limits.rejectOverlappingDeliverables) {
    for (let a = 0; a < tasks.length; a++) for (let b = a + 1; b < tasks.length; b++) {
      const left = tasks[a]!, right = tasks[b]!;
      const shared = left.expectedOutputs.filter(path => right.expectedOutputs.includes(path));
      if (shared.length) violations.push(`OVERLAPPING_DELIVERABLES:${left.key}/${right.key}:${shared.join(',')}`);
    }
  }
  for (const task of tasks) {
    if (task.expectedOutputs.length > limits.maxExpectedOutputsPerTask) warnings.push(`COMPLEXITY_HINT:${task.key}:${task.expectedOutputs.length}>${limits.maxExpectedOutputsPerTask}`);
  }
  // A Task strictly inside one predecessor's scope with no deliverable of its
  // own is a Step, not a deliverable. It now always runs inside that Task.
  for (const task of tasks) {
    if (task.dependencies.length !== 1) continue;
    const parent = tasks.find(candidate => candidate.key === task.dependencies[0]);
    if (!parent) continue;
    const nested = inside(task.scopePaths, parent.scopePaths) && task.deliverables.every(deliverable => inside([deliverable], parent.scopePaths.concat(parent.expectedOutputs)));
    const ownOutputs = task.expectedOutputs.filter(path => !parent.expectedOutputs.includes(path));
    if (nested && ownOutputs.length === 0) violations.push(`MECHANICAL_STEP:${task.key}:${parent.key}`);
    if (inside(task.scopePaths, parent.scopePaths) && ownOutputs.length > 0) warnings.push(`SHARED_MODULE_SCOPE:${task.key}/${parent.key}`);
  }
  for (const task of tasks) {
    const successor = tasks.filter(candidate => candidate.dependencies.includes(task.key));
    if (successor.length === 1 && successor[0]!.scopePaths.join('|') === task.scopePaths.join('|')) warnings.push(`MERGE_CANDIDATE:${task.key}/${successor[0]!.key}`);
  }
  const covered = proposal.requirements.filter(requirement => tasks.some(task => task.requirementIds.includes(requirement)));
  for (const requirement of proposal.requirements) if (!covered.includes(requirement)) violations.push(`UNCOVERED_REQUIREMENT:${requirement.slice(0, 80)}`);
  return { ok: violations.length === 0, taskCount: tasks.length, violations, warnings, coveredRequirements: covered };
}
