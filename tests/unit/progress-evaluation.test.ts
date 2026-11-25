import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProgress, failureSignature, type ProgressObservation, type ProgressRecord } from '../../src/application/autonomy/progress.js';

const observation = (overrides: Partial<ProgressObservation> = {}): ProgressObservation => ({
  taskKey: 'core', attemptId: '11111111-1111-4111-8111-111111111111', round: 0,
  gateReasons: ['TEST_FAILED'], failingChecks: ['pinned-test-v1-' + 'a'.repeat(64)], passingChecks: [],
  failureDetails: ['assert.equal(actual, expected) failed at tests/core.test.ts:12'], sourceDigest: 'source-1', scopeFiles: ['src/model.ts'],
  toolFailureSignature: null, ...overrides,
});
const record = (value: ProgressObservation): ProgressRecord => ({ signature: failureSignature(value), sourceDigest: value.sourceDigest, failingChecks: value.failingChecks, round: value.round });

test('the first rejection is progress: a repair prompt is allowed', () => {
  const current = observation();
  assert.equal(evaluateProgress([], current).verdict, 'PROGRESSING');
});

test('a changed source tree is progress even when the same assertion still fails', () => {
  const first = observation({ round: 0 });
  const current = observation({ round: 1, sourceDigest: 'source-2' });
  assert.equal(evaluateProgress([record(first)], current).verdict, 'PROGRESSING');
});

test('the same failure over an unchanged source tree is diagnosed after the configured repetition', () => {
  const first = observation({ round: 0 });
  const second = observation({ round: 1, sourceDigest: 'source-1' });
  assert.equal(evaluateProgress([record(first)], second).verdict, 'NO_PROGRESS');
  const policy = { maxRepeatedFailureSignatures: 3, maxRepeatedToolFailures: 3 };
  assert.equal(evaluateProgress([record(first)], second, policy).verdict, 'REPEATED_FAILURE');
  const third = observation({ round: 2, sourceDigest: 'source-1' });
  const evaluation = evaluateProgress([record(first), record(second)], third, policy);
  assert.equal(evaluation.verdict, 'NO_PROGRESS');
  assert.ok(evaluation.reasons.includes('IDENTICAL_FAILURE_REPEATED:3'));
  assert.equal(evaluation.repeated, 3);
});

test('a smaller failing-check set counts as progress', () => {
  const first = observation({ round: 0, failingChecks: ['check-a', 'check-b'] });
  const current = observation({ round: 1, failingChecks: ['check-b'], sourceDigest: 'source-2' });
  const evaluation = evaluateProgress([record(first)], current);
  assert.equal(evaluation.verdict, 'PROGRESSING');
  assert.ok(evaluation.reasons.includes('FEWER_FAILING_CHECKS'));
});

test('repeated identical tool failures trigger diagnosis even when source changed', () => {
  const policy = { maxRepeatedFailureSignatures: 10, maxRepeatedToolFailures: 3 };
  const history: ProgressRecord[] = [0, 1, 2].map(round => record(observation({ round, sourceDigest: `source-${round}`, toolFailureSignature: 'WRITE_OUTSIDE_SCOPE' })));
  const evaluation = evaluateProgress(history, observation({ round: 3, sourceDigest: 'source-3', toolFailureSignature: 'WRITE_OUTSIDE_SCOPE' }), policy);
  assert.equal(evaluation.verdict, 'NO_PROGRESS');
  assert.ok(evaluation.reasons.some(reason => reason.startsWith('TOOL_FAILURE_REPEATED')));
});

test('different failures are not collapsed into no progress', () => {
  const first = observation({ round: 0 });
  const current = observation({ round: 1, sourceDigest: 'source-1', gateReasons: ['REVIEW_REJECTED'], failingChecks: [] });
  const evaluation = evaluateProgress([record(first)], current);
  assert.equal(evaluation.verdict, 'PROGRESSING');
  assert.notEqual(failureSignature(first), failureSignature(current));
});
