import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDag, validateSnapshot, diffPlans, type TaskDependency } from '../../src/index.js';
import { snapshot } from '../fixtures/helpers.js';

const edge = (predecessor: string, successor: string): TaskDependency => ({ predecessor, successor, kind: 'task_completed' });
test('diamond dependency graph is valid', () => assert.doesNotThrow(() => validateSnapshot(snapshot())));
test('cycle is rejected even in a disconnected component', () => assert.throws(() => validateDag(['A', 'B', 'C'], [edge('B', 'C'), edge('C', 'B')]), /acyclic/));
test('self dependency is rejected', () => assert.throws(() => validateDag(['A'], [edge('A', 'A')]), /Self/));
test('duplicate dependencies are rejected', () => assert.throws(() => validateDag(['A', 'B'], [edge('A', 'B'), edge('A', 'B')]), /Duplicate/));
test('missing predecessor is rejected', () => assert.throws(() => validateDag(['A'], [edge('B', 'A')]), /absent/));
test('missing successor is rejected', () => assert.throws(() => validateDag(['A'], [edge('A', 'B')]), /absent/));
test('duplicate task keys are rejected', () => assert.throws(() => validateDag(['A', 'A'], []), /unique/));
test('milestone and requirement references are validated', () => {
  const s = snapshot(['A']);
  assert.throws(() => validateSnapshot({ ...s, requirements: ['other'] }), /unknown requirement/);
  assert.throws(() => validateSnapshot({ ...s, milestones: [{ ...s.milestones[0], taskKeys: ['missing'] }] }), /references/);
});
test('plan diff identifies additions, removal, definition and graph changes', () => {
  const a = snapshot(['A', 'B']), b = snapshot(['B', 'C']);
  const diff = diffPlans(a, { ...b, tasks: b.tasks.map(t => ({ ...t, title: 'changed' })), dependencies: [edge('B', 'C')] });
  assert.deepEqual(diff.added, ['C']); assert.deepEqual(diff.removed, ['A']); assert.deepEqual(diff.changed, ['B']);
  assert.equal(diff.dependenciesChanged, true); assert.equal(diff.milestonesChanged, true); assert.equal(diff.requirementsChanged, false);
});
test('large chain is validated without recursive stack growth', () => {
  const keys = Array.from({ length: 12000 }, (_, i) => String(i));
  assert.doesNotThrow(() => validateDag(keys, keys.slice(1).map((key, i) => edge(String(i), key))));
});
