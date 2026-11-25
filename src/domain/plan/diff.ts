import type { PlanDiff, PlanSnapshot } from '../models.js';
import { canonical } from '../serialization.js';

export function diffPlans(before: PlanSnapshot, after: PlanSnapshot): PlanDiff {
  const a = new Map(before.tasks.map(t => [t.key, canonical(t)]));
  const b = new Map(after.tasks.map(t => [t.key, canonical(t)]));
  return { added: [...b.keys()].filter(k => !a.has(k)).sort(), removed: [...a.keys()].filter(k => !b.has(k)).sort(),
    changed: [...a.keys()].filter(k => b.has(k) && b.get(k) !== a.get(k)).sort(),
    dependenciesChanged: canonical(before.dependencies) !== canonical(after.dependencies),
    milestonesChanged: canonical(before.milestones) !== canonical(after.milestones),
    requirementsChanged: canonical(before.requirements) !== canonical(after.requirements) };
}
