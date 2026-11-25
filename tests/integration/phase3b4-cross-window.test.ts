import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

const PEAK = { cacheHit: 6000, cacheMiss: 300000, output: 1200000 };
const OFF_PEAK = { cacheHit: 3000, cacheMiss: 150000, output: 600000 };
const policy = (id: string) => ({
  policyId: id, providerId: 'provider', modelId: 'fake/model', sourceReference: 'https://api-docs.deepseek.com/quick_start/pricing/ (controlled test reference)',
  verifiedAt: '2026-11-01T00:00:00.000Z', effectiveFrom: '2026-11-01T00:00:00.000Z', effectiveUntil: '2026-12-01T00:00:00.000Z',
  timezone: 'UTC', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }],
  holidayCalendarReference: 'TEST-CALENDAR-EMPTY', holidayDates: [],
  verificationStatus: 'VERIFIED' as const, currency: 'USD', unitsPerCurrency: 1000000, priceUnit: 'PER_MILLION_TOKENS' as const,
  rates: { peak: PEAK, offPeak: OFF_PEAK },
});
const dag = [
  { key: 'files', costPolicy: 'IMMEDIATE' as const },
  { key: 'files2', deps: ['files'], costPolicy: 'IMMEDIATE' as const },
  { key: 'files3', deps: ['files'], costPolicy: 'IMMEDIATE' as const },
  { key: 'files4', deps: ['files2', 'files3'], costPolicy: 'DISCOUNT_REQUIRED' as const },
  { key: 'files5', deps: ['files4'], costPolicy: 'DISCOUNT_REQUIRED' as const },
];

test('B/C: a formal five-Task project completes across two discount windows; the Night Dev report uses the existing ledger', { timeout: 300000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: dag, formal: true, clockStart: '2026-11-10T02:00:00.000Z',
    parallel: { maxConcurrentTasks: 2, peerDelayMs: 180, gateTaskKey: 'files4' },
    costScheduling: { policy: policy('five-task-window'), modelProfileId: 'fake', estimatedInputTokens: 2000, estimatedOutputTokens: 200 },
  });
  f.start();
  await f.waitIdle(() => {
    const tasks = f.core.tasks(f.version.id);
    return tasks.filter(task => ['files', 'files2', 'files3'].includes(task.spec.key)).every(task => task.status === 'COMPLETED')
      && f.status().integration?.state === 'ACCEPTED' && f.status().cost!.deferredTaskIds.some(id => tasks.find(task => task.id === id)?.spec.key === 'files4');
  }, 240000);
  const dTask = f.core.tasks(f.version.id).find(task => task.spec.key === 'files4')!;
  const dDecision = f.status().cost!.decisions.find(decision => decision.taskId === dTask.id)!;
  assert.equal(dTask.status, 'READY', 'the integration gate released D before the cost decision');
  assert.equal(dDecision.type, 'DEFER_UNTIL'); assert.equal(dDecision.nextReviewAt?.slice(0, 16), '2026-11-10T04:00');
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === dTask.id).length), 0, 'deferred D has no Attempt');
  const before = f.kernel.store.atomic(tx => tx.list('external_operations').length);
  f.clock.set('2026-11-10T04:00:01.000Z');
  await f.waitIdle(() => f.status().completedTaskIds.length === 5 && f.status().integration?.formalStatus === 'READY_FOR_HUMAN_ACCEPTANCE', 240000);
  const tasks = f.core.tasks(f.version.id);
  assert.ok(tasks.every(task => task.status === 'COMPLETED' && task.acceptanceId), JSON.stringify(tasks.map(task => [task.spec.key, task.status, task.reason])));
  assert.ok(f.kernel.store.atomic(tx => tx.list('external_operations').length) > before);
  const starts = f.status().cost!.decisions.filter(decision => decision.type === 'START_NOW');
  assert.equal(starts.filter(decision => decision.tier === 'OFF_PEAK').length, 2, 'D and E started in the discount window');
  assert.equal(starts.filter(decision => decision.tier === 'PEAK').length, 3, 'A/B/C were explicitly IMMEDIATE at peak');

  const integration = f.status().integration!;
  const report = f.continuation.costReport({
    projectId: f.project.id, planId: f.plan.id,
    recovery: { attempts: 1, successes: 1 },
    delivery: { integration: integration.state, formalStatus: integration.formalStatus, projectStatus: 'READY_FOR_HUMAN_ACCEPTANCE' },
  });
  assert.equal(report.json.tasks.accepted, 5);
  assert.equal(report.json.tasks.submitted, 5);
  assert.ok(report.json.acceptedOutcomes.every(outcome => outcome.commit), JSON.stringify(report.json.acceptedOutcomes));
  assert.equal(report.json.cost.status, 'DEFINED');
  assert.ok(report.json.cost.actualUnits > 0);
  assert.ok(report.json.cost.costPerAcceptedDeliverable! > 0);
  assert.equal(report.json.cost.simulated, true);
  assert.ok(report.json.repairs.rounds >= 5);
  assert.ok(report.json.cost.reworkCostUnits > 0);
  assert.ok(report.json.cost.reworkCostRatio! > 0);
  assert.ok(report.json.cost.reworkCostRatio! < 1, 'repair rounds are a strict subset of the attributed model cost');
  assert.ok(report.json.cost.taskActualUnits.files5! > 0);
  assert.ok(report.json.cost.models.includes('provider/fake/model'), JSON.stringify(report.json.cost.models));
  assert.deepEqual(report.json.tasks.delayedKeys, ['files4']);
  assert.equal(report.json.windows.discountStarts, 2); assert.equal(report.json.windows.peakStarts, 3);
  assert.equal(report.json.windows.utilization, 0.4);
  assert.equal(report.json.metrics.acceptedTaskRate, 1);
  assert.equal(report.json.metrics.recoverySuccessRate, 1);
  assert.equal(report.json.delivery!.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.match(report.markdown, /# Night Dev Report/);
  assert.match(report.markdown, /Cost per Accepted Deliverable/);
  assert.match(report.markdown, /Cost \(PERSISTED LEDGER\)/);
  assert.match(report.markdown, /Pricing sources:/);
  assert.match(report.markdown, /Billing reconciliation:/);
  f.stop();
});

test('C: IMMEDIATE and DISCOUNT_PREFERRED runs use the same tasks and token usage but different simulated cost', { timeout: 300000 }, async t => {
  const tasks = [{ key: 'files' }, { key: 'files2' }];
  const common = { tasks, clockStart: '2026-11-10T02:00:00.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 } };
  const immediate = await autonomyFixture(t, { ...common, costScheduling: { policy: policy('compare-immediate'), defaultStrategy: 'IMMEDIATE', modelProfileId: 'fake', estimatedInputTokens: 2000, estimatedOutputTokens: 200 } });
  immediate.start();
  await immediate.waitIdle(() => immediate.status().completedTaskIds.length === 2, 180000);
  const immediateReport = immediate.continuation.costReport({ projectId: immediate.project.id, planId: immediate.plan.id });
  assert.equal(immediateReport.json.windows.peakStarts, 2);
  assert.equal(immediateReport.json.windows.discountStarts, 0);
  immediate.stop();

  const preferred = await autonomyFixture(t, { ...common, costScheduling: { policy: policy('compare-preferred'), defaultStrategy: 'DISCOUNT_PREFERRED', modelProfileId: 'fake', estimatedInputTokens: 2000, estimatedOutputTokens: 200 } });
  preferred.start();
  await preferred.waitIdle(() => (preferred.status().cost?.deferredTaskIds.length ?? 0) === 2, 60000);
  assert.equal(preferred.kernel.store.atomic(tx => tx.list('task_attempts').length), 0);
  preferred.clock.set('2026-11-10T04:00:01.000Z');
  await preferred.waitIdle(() => preferred.status().completedTaskIds.length === 2, 180000);
  const preferredReport = preferred.continuation.costReport({ projectId: preferred.project.id, planId: preferred.plan.id });
  assert.equal(preferredReport.json.tasks.accepted, immediateReport.json.tasks.accepted);
  assert.equal(preferredReport.json.windows.discountStarts, 2);
  assert.equal(preferredReport.json.windows.peakStarts, 0);
  assert.ok(preferredReport.json.cost.actualUnits < immediateReport.json.cost.actualUnits, 'the discount window charges the off-peak rates');
  const ratio = immediateReport.json.cost.actualUnits / preferredReport.json.cost.actualUnits;
  assert.ok(ratio > 1.95 && ratio < 2.05, `peak/off-peak ratio ${ratio}`);
  const defers = preferredReport.json.windows.deferred;
  assert.equal(defers, 2);
  preferred.stop();
});

test('C: an UNKNOWN paid model operation makes the cost report PARTIAL/UNKNOWN rather than inventing a number', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files' }], clockStart: '2026-11-10T02:00:00.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 }, modelModesByRole: { pm: 'lost' },
    costScheduling: { policy: policy('partial-report'), modelProfileId: 'fake', estimatedInputTokens: 2000, estimatedOutputTokens: 200 },
  });
  f.start();
  await f.waitIdle(() => (f.status().lastError ?? '').includes('UNKNOWN') && f.kernel.store.atomic(tx => tx.list('budget_reservations').some(reservation => reservation.status === 'UNKNOWN')), 120000);
  const report = f.continuation.costReport({ projectId: f.project.id, planId: f.plan.id });
  assert.ok(['PARTIAL', 'UNKNOWN'].includes(report.json.cost.status), JSON.stringify(report.json.cost));
  assert.ok(report.json.cost.unknownUnits > 0, 'unknown cost is reported, never zero');
  assert.equal(report.json.cost.costPerAcceptedDeliverable, null);
  assert.ok(report.json.unknownOperationIds.length > 0);
  assert.match(report.markdown, /Unknown units: [1-9]/);
  const before = f.kernel.store.atomic(tx => tx.list('external_operations').length);
  f.clock.set('2026-11-10T04:00:01.000Z');
  await f.continuation.settle();
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').length), before, 'a new price window does not replay the UNKNOWN request');
  assert.ok(f.kernel.store.atomic(tx => tx.list('budget_reservations').some(reservation => reservation.status === 'UNKNOWN')), 'the unknown reservation remains');
  f.stop();
});
