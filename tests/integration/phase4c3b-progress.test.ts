import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

test('C1: an identical rejection over an unchanged artifact becomes a diagnosis request instead of another identical repair', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files' }], reviewModeByTask: { files: 'always_changes' },
    repair: { maxRepairsPerTask: 4, maxRepairsPerRun: 6, maxAttemptsPerTask: 3 },
    progress: { maxRepeatedFailureSignatures: 2, maxRepeatedToolFailures: 3 },
  });
  f.start();
  await f.waitIdle(() => f.core.tasks(f.version.id).some(task => task.status === 'BLOCKED'), 90000);
  const task = f.core.tasks(f.version.id)[0]!;
  assert.equal(task.status, 'BLOCKED');
  assert.match(task.reason ?? '', /NO_PROGRESS/);

  const records = f.kernel.store.atomic(tx => tx.list('evidence_records'));
  const progress = records.filter(record => record.evidenceType === 'AUTONOMY_PROGRESS');
  assert.ok(progress.length >= 2, JSON.stringify(progress.map(record => record.id)));
  const verdicts = progress.map(record => (f.evidence.inspect(record).content as { evaluation: { verdict: string } }).evaluation.verdict);
  assert.equal(verdicts.at(-1), 'NO_PROGRESS');
  assert.equal(f.status().progress.noProgressDetected, 1);
  const noProgress = records.filter(record => record.evidenceType === 'AUTONOMY_NO_PROGRESS');
  assert.equal(noProgress.length, 1);
  const body = f.evidence.inspect(noProgress[0]!).content as { humanActionRequestId: string; evaluation: { reasons: string[] } };
  assert.ok(body.evaluation.reasons.some(reason => reason.startsWith('IDENTICAL_FAILURE_REPEATED')));

  const repairs = records.filter(record => record.evidenceType === 'AUTONOMY_REPAIR');
  assert.ok(repairs.length < 4, 'the Task stopped before its repair allowance was exhausted');
  const directives = records.filter(record => record.evidenceType === 'REPAIR_DIRECTIVE');
  assert.ok(directives.length >= 1);
  const directive = f.evidence.inspect(directives[0]!).content as { allowedWriteScope: string[]; immutableChecks: string[]; instructions: string[]; failedAcceptance: string[] };
  assert.deepEqual(directive.allowedWriteScope, [task.spec.expectedOutputs[0]]);
  assert.ok(directive.immutableChecks.length > 0 && directive.instructions.some(text => /protected tests/i.test(text)));
  assert.ok(directive.failedAcceptance.length > 0);

  const requests = f.continuation.coordination.humanActionViews().filter(view => view.request.taskId === task.id);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.status, 'OPEN');
  assert.equal(requests[0]!.request.requiredDecision, 'DIAGNOSE_OR_REPLAN');
  assert.equal(requests[0]!.request.requestId, body.humanActionRequestId);
});

test('C2: one concrete rejection drives one targeted repair that then passes the original Task Gate', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files' }], reviewModeByTask: { files: 'changes_once' },
    repair: { maxRepairsPerTask: 2, maxRepairsPerRun: 4, maxAttemptsPerTask: 2 },
    progress: { maxRepeatedFailureSignatures: 2, maxRepeatedToolFailures: 3 },
  });
  f.start();
  await f.waitIdle(() => f.core.tasks(f.version.id).some(task => task.status === 'COMPLETED'), 90000);
  const task = f.core.tasks(f.version.id)[0]!;
  assert.equal(task.status, 'COMPLETED');
  assert.ok(task.acceptanceId);
  const records = f.kernel.store.atomic(tx => tx.list('evidence_records'));
  assert.equal(records.filter(record => record.evidenceType === 'AUTONOMY_REPAIR').length, 1);
  const directives = records.filter(record => record.evidenceType === 'REPAIR_DIRECTIVE');
  assert.equal(directives.length, 1);
  const directive = f.evidence.inspect(directives[0]!).content as { reviewReportId: string; previousRepairs: number };
  assert.ok(directive.reviewReportId);
  assert.equal(directive.previousRepairs, 0);
  const progress = records.filter(record => record.evidenceType === 'AUTONOMY_PROGRESS');
  assert.equal(progress.length, 1, 'the accepted Task produced exactly one progress observation');
  assert.equal(f.status().progress.noProgressDetected, 0);
  assert.equal(f.status().progress.lastVerdict, 'PROGRESSING');
});
