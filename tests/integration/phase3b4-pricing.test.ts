import test from 'node:test';
import assert from 'node:assert/strict';
import { executionFixture } from '../fixtures/execution-helpers.js';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';
import { CostSchedulingService, PriceWindowService, currentSegment, evaluateTier, nextOffPeak, type PriceWindowPolicyInput, type Task } from '../../src/index.js';

const SOURCE_RATES = { cacheHit: 6000, cacheMiss: 300000, output: 1200000 };
const OFF_PEAK = { cacheHit: 3000, cacheMiss: 150000, output: 600000 };
const PEAK = { cacheHit: 6000, cacheMiss: 300000, output: 1200000 };
function basePolicy(id = 'deepseek-reference-v1', override: Partial<PriceWindowPolicyInput> = {}) {
  return {
    policyId: id, providerId: 'provider', modelId: 'fake-model', pricingSnapshotId: '', sourceReference: 'https://api-docs.deepseek.com/quick_start/pricing/ (test snapshot)',
    verifiedAt: '2026-11-01T00:00:00.000Z', effectiveFrom: '2026-11-01T00:00:00.000Z', effectiveUntil: '2026-12-01T00:00:00.000Z',
    timezone: 'UTC', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }, { weekdays: [1, 2, 3, 4, 5], start: '06:00', end: '10:00' }],
    holidayCalendarReference: 'CN-2026-TEST-CALENDAR', holidayDates: ['2026-11-11'],
    verificationStatus: 'VERIFIED' as const, currency: 'USD', unitsPerCurrency: 1000000, priceUnit: 'PER_MILLION_TOKENS' as const,
    rates: { peak: PEAK, offPeak: OFF_PEAK }, ...override,
  };
}
function verifiedSource(f: ReturnType<typeof executionFixture>, key: string, model = 'fake-model') {
  return f.budget.createPricing({ provider: 'provider', modelId: model, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: SOURCE_RATES.cacheMiss, outputPrice: SOURCE_RATES.output, cachedInputPrice: SOURCE_RATES.cacheHit, tokensPerPriceUnit: 1000000, effectiveAt: '2026-10-31T00:00:00.000Z', effectiveTo: '2026-12-01T00:00:00.000Z', pricingVersion: 'b4-verified-source', verification: 'VERIFIED', pricingSource: 'VERIFIED_TEST_REFERENCE' }, key);
}
function taskWith(policy: 'IMMEDIATE' | 'DISCOUNT_PREFERRED' | 'DISCOUNT_REQUIRED', deadline?: string): Task {
  return { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', planVersionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', projectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', runId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', spec: { key: 'files', costPolicy: policy, ...(deadline ? { costDeadlineAt: deadline } : {}) } } as unknown as Task;
}

test('A: policy validation, timezone/weekend/holiday/boundary evaluation and next window', t => {
  const f = executionFixture(t), source = verifiedSource(f, 'b4-source'), service = new PriceWindowService({ kernel: f.kernel, budget: f.budget });
  const policy = service.commit(basePolicy('deepseek-reference-v1', { pricingSnapshotId: source.id }));
  assert.equal(policy.verificationStatus, 'VERIFIED');
  assert.equal(evaluateTier(policy, Date.parse('2026-11-10T02:00:00.000Z')).tier, 'PEAK');
  assert.equal(evaluateTier(policy, Date.parse('2026-11-10T00:59:00.000Z')).tier, 'OFF_PEAK');
  assert.equal(evaluateTier(policy, Date.parse('2026-11-10T04:00:00.000Z')).tier, 'OFF_PEAK', 'end boundary is exclusive');
  assert.equal(evaluateTier(policy, Date.parse('2026-11-10T06:00:00.000Z')).tier, 'PEAK', 'second peak window start is inclusive');
  assert.equal(evaluateTier(policy, Date.parse('2026-11-14T02:00:00.000Z')).tier, 'OFF_PEAK', 'weekend is off-peak');
  assert.equal(evaluateTier(policy, Date.parse('2026-11-11T02:00:00.000Z')).tier, 'OFF_PEAK', 'holiday is excluded from peak');
  assert.equal(nextOffPeak(policy, Date.parse('2026-11-10T02:00:00.000Z'))?.slice(0, 16), '2026-11-10T04:00');
  assert.equal(nextOffPeak(policy, Date.parse('2026-11-10T07:00:00.000Z'))?.slice(0, 16), '2026-11-10T10:00');
  const segment = currentSegment(policy, Date.parse('2026-11-10T02:00:00.000Z'));
  assert.deepEqual([segment.tier, segment.start, segment.end], ['PEAK', '2026-11-10T01:00:00.000Z', '2026-11-10T04:00:00.000Z']);
  assert.throws(() => service.commit(basePolicy('deepseek-reference-v1', { pricingSnapshotId: source.id, rates: { peak: OFF_PEAK, offPeak: OFF_PEAK } })), /different content/);
  const noHoliday = service.commit(basePolicy('no-holiday-calendar', { pricingSnapshotId: source.id, holidayCalendarReference: null, holidayDates: [] }));
  assert.equal(evaluateTier(noHoliday, Date.parse('2026-11-10T02:00:00.000Z')).tier, 'UNKNOWN', 'missing holiday data cannot prove a discount inside a peak window');
  const holidayless = new CostSchedulingService({ kernel: f.kernel, budget: f.budget, engine: undefined as never, humanActions: undefined as never, budgetAccountIds: [f.account.id], projectId: f.project.id, config: { enabled: true, policy: basePolicy('holidayless-evaluator', { pricingSnapshotId: source.id, holidayCalendarReference: null, holidayDates: [] }), defaultStrategy: 'DISCOUNT_REQUIRED', urgentTaskKeys: [], urgentAuthorizationReference: null, modelProfileId: 'fake-model', estimatedInputTokens: 2000, estimatedOutputTokens: 200, reviewIntervalMs: 3600000 } });
  assert.equal(holidayless.evaluate(taskWith('DISCOUNT_REQUIRED'), Date.parse('2026-11-10T02:00:00.000Z')).type, 'WAIT_FOR_VERIFIED_PRICE');
  const other = service.commit(basePolicy('weekend-only-model', { pricingSnapshotId: source.id, modelId: 'fake-model', peakWindows: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' }], discountWindows: undefined }));
  assert.equal(evaluateTier(other, Date.parse('2026-11-14T02:00:00.000Z')).tier, 'PEAK', 'a second model can have a different window calendar');
  const ny = service.commit(basePolicy('ny-window', { pricingSnapshotId: source.id, timezone: 'America/New_York', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }], holidayDates: [] }));
  assert.equal(evaluateTier(ny, Date.parse('2026-11-10T06:00:00.000Z')).tier, 'PEAK', '01:00 EST');
  assert.equal(evaluateTier(ny, Date.parse('2026-11-10T09:00:00.000Z')).tier, 'OFF_PEAK', '04:00 EST');
  const night = service.commit(basePolicy('night-window', { pricingSnapshotId: source.id, peakWindows: [{ weekdays: [1], start: '22:00', end: '02:00' }], holidayDates: [] }));
  assert.equal(evaluateTier(night, Date.parse('2026-11-09T23:00:00.000Z')).tier, 'PEAK', 'Monday 23:00');
  assert.equal(evaluateTier(night, Date.parse('2026-11-10T00:30:00.000Z')).tier, 'PEAK', 'Tuesday 00:30 belongs to the Monday window');
  assert.equal(evaluateTier(night, Date.parse('2026-11-10T02:30:00.000Z')).tier, 'OFF_PEAK');
  assert.equal(evaluateTier(night, Date.parse('2026-11-09T20:00:00.000Z')).tier, 'OFF_PEAK');
});

test('A: snapshot derivation uses the approved tier rates and the existing pricing store', t => {
  const f = executionFixture(t), source = verifiedSource(f, 'b4-source2'), service = new PriceWindowService({ kernel: f.kernel, budget: f.budget });
  f.clock.set('2026-11-10T02:00:00.000Z');
  const policy = service.commit(basePolicy('snapshot-window', { pricingSnapshotId: source.id }));
  const peak = service.ensureSnapshot(policy, Date.parse('2026-11-10T02:00:00.000Z'));
  assert.ok(peak); assert.equal(peak!.inputPrice, PEAK.cacheMiss);
  assert.equal(f.budget.pricing('provider', 'fake-model').id, peak!.id, 'the Gateway price lookup sees the peak segment');
  const off = service.ensureSnapshot(policy, Date.parse('2026-11-10T05:00:00.000Z'));
  assert.ok(off); assert.equal(off!.inputPrice, OFF_PEAK.cacheMiss); assert.notEqual(off!.id, peak!.id);
  assert.equal(service.ensureSnapshot(policy, Date.parse('2026-11-10T02:00:00.000Z'))!.id, peak!.id, 'same segment is idempotent');
});

test('A: evaluator returns START_NOW, DEFER_UNTIL, WAIT and BLOCKED from verified facts', t => {
  const f = executionFixture(t), source = verifiedSource(f, 'b4-source3'), policy = basePolicy('evaluator', { pricingSnapshotId: source.id });
  const service = new CostSchedulingService({ kernel: f.kernel, budget: f.budget, engine: undefined as never, humanActions: undefined as never, budgetAccountIds: [f.account.id], projectId: f.project.id, config: { enabled: true, policy, defaultStrategy: 'IMMEDIATE', urgentTaskKeys: [], urgentAuthorizationReference: null, modelProfileId: 'fake-model', estimatedInputTokens: 2000, estimatedOutputTokens: 200, reviewIntervalMs: 3600000 } });
  const required = taskWith('DISCOUNT_REQUIRED'), immediate = taskWith('IMMEDIATE'), preferred = taskWith('DISCOUNT_PREFERRED');
  assert.equal(service.evaluate(required, Date.parse('2026-11-10T02:00:00.000Z')).type, 'DEFER_UNTIL');
  const start = service.evaluate(required, Date.parse('2026-11-10T04:05:00.000Z'));
  assert.equal(start.type, 'START_NOW'); assert.equal(start.tier, 'OFF_PEAK'); assert.ok(start.estimatedCostUnits! > 0);
  assert.equal(service.evaluate(immediate, Date.parse('2026-11-10T02:00:00.000Z')).type, 'START_NOW');
  const deadline = taskWith('DISCOUNT_PREFERRED', '2026-11-10T03:00:00.000Z');
  assert.equal(service.evaluate(deadline, Date.parse('2026-11-10T02:00:00.000Z')).type, 'START_NOW', 'an approved deadline may run at peak');
  assert.equal(service.evaluate(preferred, Date.parse('2026-11-10T02:00:00.000Z')).type, 'DEFER_UNTIL');
  const small = f.budget.createAccount({ projectId: f.project.id, scope: 'TASK', scopeId: f.task.id, parentId: null, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10, reservationLimit: 10, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, 'b4-tiny-budget');
  const tight = new CostSchedulingService({ kernel: f.kernel, budget: f.budget, engine: undefined as never, humanActions: undefined as never, budgetAccountIds: [small.id], projectId: f.project.id, config: { enabled: true, policy, defaultStrategy: 'IMMEDIATE', urgentTaskKeys: [], urgentAuthorizationReference: null, modelProfileId: 'fake-model', estimatedInputTokens: 2000, estimatedOutputTokens: 200, reviewIntervalMs: 3600000 } });
  assert.equal(tight.evaluate(immediate, Date.parse('2026-11-10T04:05:00.000Z')).type, 'BLOCKED_BY_BUDGET');
  const unavailable = service.evaluate(immediate, Date.parse('2026-11-10T04:05:00.000Z'), false);
  assert.equal(unavailable.type, 'HUMAN_APPROVAL_REQUIRED');
  const expiredPolicy = basePolicy('expired', { pricingSnapshotId: source.id, effectiveFrom: '2026-10-01T00:00:00.000Z', effectiveUntil: '2026-10-02T00:00:00.000Z', verifiedAt: '2026-10-01T00:00:00.000Z' });
  const expired = new CostSchedulingService({ kernel: f.kernel, budget: f.budget, engine: undefined as never, humanActions: undefined as never, budgetAccountIds: [f.account.id], projectId: f.project.id, config: { enabled: true, policy: expiredPolicy, defaultStrategy: 'IMMEDIATE', urgentTaskKeys: [], urgentAuthorizationReference: null, modelProfileId: 'fake-model', estimatedInputTokens: 2000, estimatedOutputTokens: 200, reviewIntervalMs: 3600000 } });
  assert.equal(expired.evaluate(required, Date.parse('2026-11-10T04:05:00.000Z')).type, 'WAIT_FOR_VERIFIED_PRICE');
});

test('A: an urgent Task is permitted at peak only with an explicit authorization reference', t => {
  const f = executionFixture(t), source = verifiedSource(f, 'b4-source4'), policy = basePolicy('urgent', { pricingSnapshotId: source.id });
  const service = new CostSchedulingService({ kernel: f.kernel, budget: f.budget, engine: undefined as never, humanActions: undefined as never, budgetAccountIds: [f.account.id], projectId: f.project.id, config: { enabled: true, policy, defaultStrategy: 'IMMEDIATE', urgentTaskKeys: ['files'], urgentAuthorizationReference: 'URGENT-PROD-INCIDENT-42', modelProfileId: 'fake-model', estimatedInputTokens: 2000, estimatedOutputTokens: 200, reviewIntervalMs: 3600000 } });
  const decision = service.evaluate(taskWith('DISCOUNT_REQUIRED'), Date.parse('2026-11-10T02:00:00.000Z'));
  assert.equal(decision.type, 'START_NOW'); assert.equal(decision.via, 'URGENT_AUTHORIZED'); assert.equal(decision.authorizationReference, 'URGENT-PROD-INCIDENT-42');
});

test('B: an expired price policy never starts a DISCOUNT_REQUIRED Task and raises a durable request', { timeout: 120000 }, async t => {
  const expired = basePolicy('expired-driver', { modelId: 'fake/model', effectiveFrom: '2026-11-01T00:00:00.000Z', effectiveUntil: '2026-11-02T00:00:00.000Z', verifiedAt: '2026-11-01T00:00:00.000Z', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }], holidayDates: [] });
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files', costPolicy: 'DISCOUNT_REQUIRED' }], clockStart: '2026-11-10T02:00:00.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 },
    costScheduling: { policy: expired, urgentTaskKeys: [], modelProfileId: 'fake', estimatedInputTokens: 2000, estimatedOutputTokens: 200 },
  });
  f.start();
  await f.waitIdle(() => (f.status().cost?.decisions.some(decision => decision.type === 'WAIT_FOR_VERIFIED_PRICE') ?? false) && f.status().humanActionsOpen > 0, 60000);
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').length), 0);
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').length), 0);
  assert.equal(f.core.tasks(f.version.id)[0]!.status, 'READY');
  assert.equal(f.continuation.driver.cost!.decisions(f.project.id)[0]!.type, 'WAIT_FOR_VERIFIED_PRICE');
  f.stop();
});

test('A/B: an explicitly urgent Task starts at peak and records its authorization', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files', costPolicy: 'DISCOUNT_REQUIRED' }], clockStart: '2026-11-10T02:00:00.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 },
    costScheduling: { policy: basePolicy('urgent-driver', { modelId: 'fake/model', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }], holidayDates: [] }), urgentTaskKeys: ['files'], urgentAuthorizationReference: 'URGENT-INCIDENT-42', modelProfileId: 'fake' },
  });
  f.start();
  await f.waitIdle(() => f.status().completedTaskIds.length === 1, 90000);
  const decision = f.continuation.driver.cost!.decisions(f.project.id).find(item => item.type === 'START_NOW')!;
  assert.equal(decision.via, 'URGENT_AUTHORIZED'); assert.equal(decision.tier, 'PEAK'); assert.equal(decision.authorizationReference, 'URGENT-INCIDENT-42');
  f.stop();
});

test('B: a Task already running when the discount window closes finishes without a forced cancellation or duplicate Attempt', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files', costPolicy: 'DISCOUNT_REQUIRED' }], clockStart: '2026-11-10T04:00:01.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 1500 },
    costScheduling: { policy: basePolicy('span-window', { modelId: 'fake/model', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }, { weekdays: [1, 2, 3, 4, 5], start: '06:00', end: '10:00' }], holidayDates: [] }), modelProfileId: 'fake' },
  });
  f.start();
  await f.waitIdle(() => f.status().activeTaskIds.length > 0, 60000);
  f.clock.set('2026-11-10T06:00:01.000Z');
  await f.waitIdle(() => f.status().completedTaskIds.length === 1, 90000);
  const task = f.core.tasks(f.version.id)[0]!;
  assert.equal(task.status, 'COMPLETED');
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === task.id).length), 1, 'no forced retry was created');
  assert.ok(f.continuation.driver.cost!.decisions(f.project.id).some(decision => decision.type === 'START_NOW' && decision.tier === 'OFF_PEAK'));
  f.stop();
});

test('C5: a deferred old-plan Task cannot be started by its timer after a new PlanVersion is activated', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files', costPolicy: 'DISCOUNT_REQUIRED' }], clockStart: '2026-11-10T02:00:00.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 },
    costScheduling: { policy: basePolicy('plan-switch-window', { modelId: 'fake/model', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }], holidayDates: [] }), modelProfileId: 'fake' },
  });
  const oldTask = f.core.tasks(f.version.id)[0]!;
  f.start();
  await f.waitIdle(() => (f.status().cost?.deferredTaskIds.length ?? 0) > 0, 60000);
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === oldTask.id).length), 0);
  const next = f.core.createVersion(f.plan.id, f.version.id, f.version.snapshot, 'b4-plan-v2');
  f.core.approveVersion(next.id, next.rowVersion, next.contentHash, 'owner', 'b4-plan-v2-approval');
  const nextTasks = f.core.tasks(next.id);
  for (const role of ['pm', 'planner', 'builder', 'reviewer'] as const) {
    const previous = f.roles[role]!;
    const { id, rowVersion, createdAt, updatedAt, content_hash, ...config } = previous;
    void rowVersion; void createdAt; void updatedAt; void content_hash;
    f.registry.registerRoleContract({ ...config, role_version: previous.role_version + 1, previous_version_id: id, permission_scope: { ...config.permission_scope, task_ids: nextTasks.map(task => task.id) } }, `b4-role-${role}-v2`);
  }
  f.core.activateVersion(next.id, f.version.id, 'b4-plan-v2-activate');
  assert.equal(f.core.tasks(f.version.id)[0]!.status, 'CANCELLED');
  f.clock.set('2026-11-10T04:00:01.000Z');
  await f.waitIdle(() => f.status().completedTaskIds.length === 1, 120000);
  const newTask = f.core.tasks(next.id)[0]!;
  assert.equal(newTask.status, 'COMPLETED');
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').filter(attempt => attempt.taskId === oldTask.id).length), 0, 'the old timer never created an old-plan Attempt');
  assert.ok(f.continuation.driver.cost!.decisions(f.project.id).some(decision => decision.taskId === newTask.id && decision.type === 'START_NOW'));
  f.stop();
});

test('A: a DISCOUNT_REQUIRED Task is deferred without an Attempt and starts after the fake clock enters the next window', { timeout: 180000 }, async t => {
  const f = await autonomyFixture(t, {
    tasks: [{ key: 'files', costPolicy: 'DISCOUNT_REQUIRED' }], clockStart: '2026-11-10T02:00:00.000Z', parallel: { maxConcurrentTasks: 1, peerDelayMs: 100 },
    costScheduling: {
      policy: basePolicy('driver-window', { modelId: 'fake/model', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }], holidayDates: [] }),
      urgentTaskKeys: [], modelProfileId: 'fake', estimatedInputTokens: 2000, estimatedOutputTokens: 200,
    },
  });
  f.start();
  await f.waitIdle(() => (f.status().cost?.deferredTaskIds.length ?? 0) > 0, 60000);
  const decision = f.status().cost!.decisions.find(item => item.taskId === f.tasks[0]!.id)!;
  assert.equal(decision.type, 'DEFER_UNTIL'); assert.equal(decision.tier, 'PEAK'); assert.equal(decision.nextReviewAt?.slice(0, 16), '2026-11-10T04:00');
  assert.equal(f.kernel.store.atomic(tx => tx.list('task_attempts').length), 0, 'a deferred Task creates no Attempt');
  assert.equal(f.kernel.store.atomic(tx => tx.list('external_operations').length), 0, 'a deferred Task sends no external Operation');
  assert.equal(f.status().worktrees.length, 0, 'a deferred Task reserves no Worktree');
  const timers = f.engine.status().timers.filter(timer => timer.spec.timerType === 'scheduled_wakeup');
  assert.equal(timers.length, 1, 'one durable window timer exists');
  f.clock.set('2026-11-10T04:00:01.000Z');
  await f.waitIdle(() => f.status().completedTaskIds.length === 1, 120000);
  assert.equal(f.core.tasks(f.version.id)[0]!.status, 'COMPLETED');
  assert.ok(f.status().cost!.decisions.some(item => item.type === 'START_NOW' && item.tier === 'OFF_PEAK'));
  assert.ok(f.kernel.store.atomic(tx => tx.list('external_operations').length) > 0);
  f.stop();
});
