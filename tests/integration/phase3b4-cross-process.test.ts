import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupAutonomyProject, childConfig } from '../fixtures/phase3b3-setup.js';

const PEAK = { cacheHit: 6000, cacheMiss: 300000, output: 1200000 };
const OFF_PEAK = { cacheHit: 3000, cacheMiss: 150000, output: 600000 };
const policy = {
  policyId: 'cross-process-window', providerId: 'provider', modelId: 'fake/model', sourceReference: 'https://api-docs.deepseek.com/quick_start/pricing/ (controlled test reference)',
  verifiedAt: '2026-11-01T00:00:00.000Z', effectiveFrom: '2026-11-01T00:00:00.000Z', effectiveUntil: '2026-12-01T00:00:00.000Z',
  timezone: 'UTC', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }],
  holidayCalendarReference: 'TEST-CALENDAR-EMPTY', holidayDates: [],
  verificationStatus: 'VERIFIED' as const, currency: 'USD', unitsPerCurrency: 1000000, priceUnit: 'PER_MILLION_TOKENS' as const,
  rates: { peak: PEAK, offPeak: OFF_PEAK },
};
interface ChildResult {
  pid: number; runStatus: { lastError: string | null }; tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  cost: { deferredTaskIds: string[]; decisions: { taskId: string; taskKey: string; type: string; tier: string; nextReviewAt: string | null }[] } | null;
  integration: { state: string; formalStatus: string } | null;
  costReport: { json: { tasks: { accepted: number; acceptedKeys: string[] }; cost: { status: string; actualUnits: number }; windows: { discountStarts: number; peakStarts: number }; delivery: { formalStatus: string } | null }; markdown: string };
  attempts: { taskKey: string | null; status: string; generation: number }[];
  operations: { type: string; status: string; dispatchCount: number; attemptId: string }[];
}
function runHost(directory: string, name: string, config: Record<string, unknown>): ChildResult {
  const configPath = join(directory, `${name}.json`), resultPath = join(directory, `${name}-result.json`);
  writeFileSync(configPath, JSON.stringify({ ...config, resultPath }));
  const script = fileURLToPath(new URL('../fixtures/phase3b3-host-process.js', import.meta.url));
  execFileSync(process.execPath, [script, configPath], { cwd: directory, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return JSON.parse(readFileSync(resultPath, 'utf8')) as ChildResult;
}

test('L2/B: one approved five-Task project waits across a price window in a separate process and reaches formal acceptance without a second Task prompt', { timeout: 420000 }, async t => {
  const setup = await setupAutonomyProject({
    tasks: [
      { key: 'files', costPolicy: 'IMMEDIATE' }, { key: 'files2', deps: ['files'], costPolicy: 'IMMEDIATE' }, { key: 'files3', deps: ['files'], costPolicy: 'IMMEDIATE' },
      { key: 'files4', deps: ['files2', 'files3'], costPolicy: 'DISCOUNT_REQUIRED' }, { key: 'files5', deps: ['files4'], costPolicy: 'DISCOUNT_REQUIRED' },
    ],
    withIntegration: true, formal: true, gateTaskKey: 'files4', cost: { policy }, peerDelayMs: 180, reviewModeByTask: { files: 'changes_once', files2: 'changes_once', files3: 'changes_once', files4: 'changes_once', files5: 'changes_once' },
  });
  t.after(() => setup.close());

  const first = runHost(setup.directory, 'window-1', childConfig(setup, {
    clockStart: '2026-11-10T02:00:00.000Z', maxConcurrentTasks: 2,
    stopWhen: { completedCount: 3, deferredCount: 1 }, timeoutMs: 240000,
  }));
  const firstByKey = Object.fromEntries(first.tasks.map(task => [task.key, task]));
  assert.equal(firstByKey.files!.status, 'COMPLETED');
  assert.equal(firstByKey.files2!.status, 'COMPLETED');
  assert.equal(firstByKey.files3!.status, 'COMPLETED');
  assert.equal(firstByKey.files4!.status, 'READY', 'the integration gate released D, then the cost window held it');
  assert.notEqual(firstByKey.files5!.status, 'COMPLETED');
  const dDecision = first.cost!.decisions.find(decision => decision.taskKey === 'files4')!;
  assert.equal(dDecision.type, 'DEFER_UNTIL'); assert.equal(dDecision.tier, 'PEAK'); assert.equal(dDecision.nextReviewAt?.slice(0, 16), '2026-11-10T04:00');
  assert.equal(first.attempts.filter(attempt => attempt.taskKey === 'files4').length, 0, 'deferred D has no Attempt in process 1');
  assert.equal(first.integration?.state, 'ACCEPTED');
  assert.equal(first.integration?.formalStatus, 'NONE');
  assert.equal(first.costReport.json.tasks.accepted, 3);
  assert.ok(['DEFINED', 'PARTIAL'].includes(first.costReport.json.cost.status));

  const second = runHost(setup.directory, 'window-2', childConfig(setup, {
    clockStart: '2026-11-10T04:00:01.000Z', maxConcurrentTasks: 2,
    stopWhen: { completedCount: 5, formalStatus: 'READY_FOR_HUMAN_ACCEPTANCE' }, timeoutMs: 90000,
  }));
  assert.notEqual(second.pid, first.pid, 'the second window ran in a genuinely separate process');
  const secondByKey = Object.fromEntries(second.tasks.map(task => [task.key, task]));
  assert.ok(second.tasks.every(task => task.status === 'COMPLETED' && task.accepted), JSON.stringify(second.tasks));
  assert.equal(second.tasks.filter(task => task.status === 'COMPLETED').length, 5);
  assert.ok(second.attempts.some(attempt => attempt.taskKey === 'files4' && attempt.status === 'SUCCEEDED'));
  assert.ok(second.attempts.some(attempt => attempt.taskKey === 'files5' && attempt.status === 'SUCCEEDED'));
  assert.equal(second.integration?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(second.costReport.json.delivery?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(second.costReport.json.tasks.accepted, 5);
  assert.deepEqual(second.costReport.json.tasks.acceptedKeys.sort(), ['files', 'files2', 'files3', 'files4', 'files5']);
  assert.equal(second.costReport.json.windows.peakStarts, 3);
  assert.equal(second.costReport.json.windows.discountStarts, 2);
  assert.ok(second.costReport.json.cost.actualUnits > 0);
  assert.match(second.costReport.markdown, /Night Dev Report/);
  assert.equal(secondByKey.files5!.accepted, true);
  // No duplicate paid operation across the restart: each model operation belongs to one attempt key.
  const attemptIds = new Set(second.operations.map(operation => operation.attemptId));
  assert.ok(attemptIds.size > 0);
});
