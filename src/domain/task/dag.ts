import { ensure } from '../errors.js';
import { SnapshotSchema, type PlanSnapshot, type Task, type TaskDependency } from '../models.js';

export function validateDag(keys: readonly string[], edges: readonly TaskDependency[]): void {
  const nodes = new Set(keys);
  ensure(nodes.size === keys.length, 'DUPLICATE_TASK', 'Task keys must be unique');
  const adjacency = new Map(keys.map(k => [k, [] as string[]]));
  const degree = new Map(keys.map(k => [k, 0]));
  const seen = new Set<string>();
  for (const e of edges) {
    ensure(nodes.has(e.predecessor) && nodes.has(e.successor), 'MISSING_TASK', 'Dependency references an absent task');
    ensure(e.predecessor !== e.successor, 'SELF_DEPENDENCY', 'Self dependency is forbidden');
    const key = `${e.predecessor}:${e.successor}`;
    ensure(!seen.has(key), 'DUPLICATE_DEPENDENCY', 'Duplicate dependency'); seen.add(key);
    adjacency.get(e.predecessor)?.push(e.successor);
    degree.set(e.successor, (degree.get(e.successor) ?? 0) + 1);
  }
  const ready = keys.filter(k => degree.get(k) === 0);
  let visited = 0;
  for (let i = 0; i < ready.length; i++) {
    const current = ready[i]; if (current === undefined) continue;
    visited++;
    for (const next of adjacency.get(current) ?? []) {
      const d = (degree.get(next) ?? 0) - 1; degree.set(next, d); if (d === 0) ready.push(next);
    }
  }
  ensure(visited === nodes.size, 'CYCLIC_DEPENDENCY', 'Task graph must be acyclic');
}
export function validateSnapshot(input: unknown): PlanSnapshot {
  const s = SnapshotSchema.parse(input);
  validateDag(s.tasks.map(t => t.key), s.dependencies);
  const requirements = new Set(s.requirements);
  ensure(requirements.size === s.requirements.length, 'DUPLICATE_REQUIREMENT', 'Requirements must be unique');
  const tasks = new Set(s.tasks.map(t => t.key));
  for (const t of s.tasks) {
    ensure(t.requirementIds.every(r => requirements.has(r)), 'MISSING_REQUIREMENT', 'Task references unknown requirement');
    ensure(new Set(t.requiredChecks).size === t.requiredChecks.length, 'DUPLICATE_CHECK', 'Check keys must be unique');
  }
  ensure(new Set(s.milestones.map(m => m.key)).size === s.milestones.length, 'DUPLICATE_MILESTONE', 'Milestone keys must be unique');
  for (const m of s.milestones) ensure(new Set(m.taskKeys).size === m.taskKeys.length && m.taskKeys.every(k => tasks.has(k)), 'INVALID_MILESTONE', 'Milestone task references must exist and be unique');
  return s;
}
export function predecessors(key: string, edges: readonly TaskDependency[]): readonly string[] {
  return edges.filter(e => e.successor === key).map(e => e.predecessor);
}
export function dependenciesSatisfied(task: Task, tasks: readonly Task[], edges: readonly TaskDependency[]): boolean {
  return predecessors(task.spec.key, edges).every(k => tasks.some(t => t.spec.key === k && t.status === 'COMPLETED'));
}
