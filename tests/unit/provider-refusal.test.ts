import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyProviderRefusal } from '../../src/application/providers/egress-gateway.js';

/** A refusal is only safe to resend when it is a definite rejection. The Host
 * distinguishes a short burst window from an exhausted quota so it can defer a
 * Task instead of hammering the provider or failing the work. */
test('9A-1: a burst refusal is transient and honours Retry-After', () => {
  const burst = classifyProviderRefusal({
    status: 429, nowMs: 0, retryAfter: '12',
    body: '{"error":{"code":"limit_burst_rate","message":"Request rate increased too quickly"}}',
  });
  assert.equal(burst.kind, 'TRANSIENT');
  assert.equal(burst.retryAfterMs, 12000);

  const fromBody = classifyProviderRefusal({ status: 429, nowMs: 0, body: '{"retry_after_ms":2500}' });
  assert.equal(fromBody.retryAfterMs, 2500);

  const httpDate = classifyProviderRefusal({ status: 503, nowMs: Date.parse('2026-11-24T00:00:00.000Z'), retryAfter: 'Tue, 24 Nov 2026 00:00:30 GMT' });
  assert.equal(httpDate.kind, 'TRANSIENT');
  assert.equal(httpDate.retryAfterMs, 30000);
});

test('9A-2: an exhausted quota is reported as QUOTA and never treated as a burst', () => {
  for (const body of [
    '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
    '{"message":"daily limit reached"}',
    '{"error":"billing hard limit"}',
  ]) {
    const verdict = classifyProviderRefusal({ status: 429, nowMs: 0, body });
    assert.equal(verdict.kind, 'QUOTA', body);
  }
});

test('9A-3: other statuses are not refusals', () => {
  assert.equal(classifyProviderRefusal({ status: 400, nowMs: 0, body: '{"error":"bad request"}' }).kind, 'NONE');
  assert.equal(classifyProviderRefusal({ status: 200, nowMs: 0 }).kind, 'NONE');
});
