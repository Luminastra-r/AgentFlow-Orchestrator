import test from 'node:test';
import assert from 'node:assert/strict';
import { miniExecutionFixture } from '../fixtures/phase3b1-mini-fixture.js';
import { recordDeliveryGap } from '../../src/application/delivery/gaps.js';

test('five Tasks in one approved plan traverse FakeAgent evidence and original Gate without implying delivery', async t => {
  const f = miniExecutionFixture(t);
  for (const task of f.core.tasks(f.version.id)) {
    const attempt = await f.agent.begin(task.id, `mini-${task.spec.key}`);
    const gate = await f.agent.execute(attempt, {model:false}, `mini-${task.spec.key}-execute`);
    assert.equal(gate.status,'ACCEPTED');
    assert.equal(f.core.getTask(task.id).status,'COMPLETED');
    const evidence = f.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === attempt.id));
    assert.ok(evidence.some(e => e.evidenceType === 'FILE_ARTIFACT' && e.evidenceSource === 'RUNTIME_OBSERVATION'));
    assert.ok(evidence.some(e => e.evidenceType === 'TEST_REPORT' && e.evidenceSource === 'SYSTEM_VERIFICATION'));
  }
  assert.equal(f.core.tasks(f.version.id).length,5);
  for (const milestone of f.core.milestones(f.version.id)) assert.equal(recordDeliveryGap(f.kernel,f.version.id,'MILESTONE',milestone.id,`gap-${milestone.id}`).status,'INCOMPLETE');
  assert.equal(recordDeliveryGap(f.kernel,f.version.id,'PROJECT',f.project.id,'project-gap-workers').status,'INCOMPLETE');
});
