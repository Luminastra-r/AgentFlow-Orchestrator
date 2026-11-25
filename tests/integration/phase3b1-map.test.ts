import test from 'node:test';
import assert from 'node:assert/strict';
import { executionFixture } from '../fixtures/execution-helpers.js';
import { goalMap, goalMapJson, goalMapText } from '../../src/application/delivery/goal-map.js';
import { tracePlan } from '../../src/application/delivery/trace.js';

test('goal map is a read-only view of approved plan and does not claim project delivery', t => {
  const f = executionFixture(t);
  const before = f.core.getTask(f.task.id);
  const map = goalMap(f.store, f.evidence, f.plan.id);
  assert.equal(map.goals[0]?.requirement, 'R1');
  assert.equal(map.goals[0]?.taskIds[0], f.task.id);
  assert.equal(map.tasks?.[0]?.fog, 'DISCOVERED');
  assert.equal(map.projectDelivery, 'UNKNOWN');
  assert.equal(JSON.parse(goalMapJson(map)).projectId, f.project.id);
  assert.match(goalMapText(map), /Project delivery: UNKNOWN/);
  assert.deepEqual(f.core.getTask(f.task.id), before);
  const trace = tracePlan(f.kernel, f.evidence, f.version.id);
  assert.deepEqual(trace.requirements[0]?.taskIds, [f.task.id]);
  assert.ok(trace.gaps.some(g => g.includes('lacks trusted evidence')));
});
