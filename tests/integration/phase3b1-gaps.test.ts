import test from 'node:test';
import assert from 'node:assert/strict';
import { activeFixture } from '../fixtures/helpers.js';
import { SqliteExecutionStore, ExecutionKernel, runtime } from '../../src/index.js';
import { recordDeliveryGap } from '../../src/application/delivery/gaps.js';

test('upper-layer gap evaluations are durable, idempotent and never complete work', t => {
  const f = activeFixture(t);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(f.db), runtime);
  const milestone = f.core.milestones(f.version.id)[0];
  assert.ok(milestone);
  const result = recordDeliveryGap(kernel, f.version.id, 'MILESTONE', milestone.id, 'milestone-gap');
  assert.equal(result.status, 'INCOMPLETE');
  assert.deepEqual(recordDeliveryGap(kernel, f.version.id, 'MILESTONE', milestone.id, 'milestone-gap'), result);
  assert.equal(f.core.events(f.plan.projectId).filter(e => e.id === result.eventId).length, 1);
  assert.equal(f.core.milestones(f.version.id)[0]?.status, 'PENDING');
  const project = recordDeliveryGap(kernel, f.version.id, 'PROJECT', f.plan.projectId, 'project-gap');
  assert.equal(project.status, 'INCOMPLETE');
  assert.throws(() => recordDeliveryGap(kernel, f.version.id, 'PROJECT', milestone.id, 'wrong-project'));
});
