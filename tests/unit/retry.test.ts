import test from 'node:test';
import assert from 'node:assert/strict';
import { retryDelay, classify, ConsumerError, defaultRetry, RetryPolicySchema } from '../../src/index.js';
test('retry backoff is exponential and capped', () => {
  const p = { ...defaultRetry, baseDelayMs: 100, maxDelayMs: 500, jitter: 0 };
  assert.deepEqual([1, 2, 3, 4, 5].map(n => retryDelay(p, n, () => 0.5)), [100, 200, 400, 500, 500]);
});
test('jitter is configurable, bounded and reproducible', () => {
  const p = { ...defaultRetry, baseDelayMs: 100, maxDelayMs: 120, jitter: 0.5 };
  assert.equal(retryDelay(p, 1, () => 0), 50); assert.equal(retryDelay(p, 1, () => 1), 120);
  assert.equal(retryDelay({ ...p, jitter: 0 }, 1, () => 0), 100);
});
test('invalid retry configurations and random values are rejected', () => {
  assert.throws(() => RetryPolicySchema.parse({ ...defaultRetry, maxAttempts: 0 }));
  assert.throws(() => retryDelay(defaultRetry, 0, () => 0)); assert.throws(() => retryDelay(defaultRetry, 1, () => 2));
});
for (const kind of ['TRANSIENT_ERROR', 'PERMANENT_ERROR', 'CONFIGURATION_ERROR', 'VALIDATION_ERROR', 'UNKNOWN_ERROR'] as const)
  test(`error classification preserves ${kind}`, () => assert.equal(classify(new ConsumerError(kind, 'message')).kind, kind));
test('unrecognized exceptions become bounded unknown errors', () => assert.equal(classify(new Error('unexpected')).kind, 'UNKNOWN_ERROR'));
