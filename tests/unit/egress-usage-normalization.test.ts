import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeEgressUsage } from '../../src/application/providers/egress-protocol.js';

/** ModelScope's OpenAI-compatible usage omits `prompt_tokens_details.cached_tokens`.
 * Treating a missing cache counter as unknown left every Builder call UNKNOWN,
 * which in turn blocked the settlement gate after a fully communicated bill. */
test('8B-1: a usage body without cached_tokens settles with zero cached input', () => {
  assert.deepEqual(
    normalizeEgressUsage({ prompt_tokens: 31711, completion_tokens: 41, total_tokens: 31752, prompt_tokens_details: { text_tokens: 31711 } }),
    { inputTokens: 31711, outputTokens: 41, cachedTokens: 0 },
  );
  assert.deepEqual(
    normalizeEgressUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } }),
    { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
  );
});

test('8B-2: an inconsistent or malformed usage body still refuses to settle', () => {
  assert.equal(normalizeEgressUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 }), null);
  assert.equal(normalizeEgressUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 'many' } }), null);
  assert.equal(normalizeEgressUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 50 } }), null);
  assert.equal(normalizeEgressUsage(null), null);
});
