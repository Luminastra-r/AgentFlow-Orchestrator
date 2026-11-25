import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyReviewerOrigin, classifyReviewerProvider, satisfiesProductionReview } from '../../src/application/roles/reviewer-source.js';

test('5C-C1: a loopback origin is a local fixture, never a real reviewer', () => {
  for (const origin of ['http://127.0.0.1:8080', 'http://localhost:3000', 'http://[::1]:9000', 'https://127.0.0.1']) {
    assert.equal(classifyReviewerOrigin(origin), 'LOCAL_DETERMINISTIC_FIXTURE', origin);
  }
});

test('5C-C2: only a non-loopback origin counts as an independent real reviewer', () => {
  for (const origin of ['https://api.deepseek.com', 'https://api-inference.modelscope.cn', 'https://example.com:8443']) {
    assert.equal(classifyReviewerOrigin(origin), 'REAL_INDEPENDENT_REVIEWER', origin);
  }
});

test('5C-C3: a missing provider is REVIEWER_UNAVAILABLE, an originless one is REVIEWER_UNKNOWN', () => {
  const providers = [{ id: 'a', securityContext: () => ({ origin: 'https://api.example.com' }) }, { id: 'b', securityContext: () => ({}) }];
  assert.equal(classifyReviewerProvider(providers, 'a'), 'REAL_INDEPENDENT_REVIEWER');
  assert.equal(classifyReviewerProvider(providers, 'b'), 'REVIEWER_UNKNOWN');
  assert.equal(classifyReviewerProvider(providers, 'missing'), 'REVIEWER_UNAVAILABLE');
  assert.equal(classifyReviewerProvider([{ id: 'c', securityContext: () => null }], 'c'), 'REVIEWER_UNKNOWN');
  assert.equal(classifyReviewerProvider([{ id: 'd', securityContext: () => { throw new Error('no context'); } }], 'd'), 'REVIEWER_UNKNOWN');
});

test('5C-C4: production review trust accepts only a real independent reviewer', () => {
  assert.equal(satisfiesProductionReview('REAL_INDEPENDENT_REVIEWER'), true);
  assert.equal(satisfiesProductionReview('LOCAL_DETERMINISTIC_FIXTURE'), false);
  assert.equal(satisfiesProductionReview('REVIEWER_UNAVAILABLE'), false);
  assert.equal(satisfiesProductionReview('REVIEWER_UNKNOWN'), false);
  assert.equal(satisfiesProductionReview(undefined), false);
});

test('5C-C5: provenance cannot be influenced by a caller-supplied label', () => {
  // The classifier only looks at the provider object, so a name that claims to be
  // a reviewer changes nothing.
  const providers = [{ id: 'reviewer', securityContext: () => ({ origin: 'http://127.0.0.1:1' }) }];
  assert.equal(classifyReviewerProvider(providers, 'reviewer'), 'LOCAL_DETERMINISTIC_FIXTURE');
});
