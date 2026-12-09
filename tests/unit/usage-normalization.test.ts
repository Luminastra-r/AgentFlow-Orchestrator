import assert from 'node:assert/strict';
import test from 'node:test';
import { readStandardUsage, totalMatches } from '../../src/domain/usage.js';

test('install-K: standard OpenAI usage is read as-is', () => {
  const usage = { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } };
  const parsed = readStandardUsage(usage);
  assert.deepEqual(parsed, { input: 32, output: 8, total: 40, cached: 0 });
  assert.equal(totalMatches(parsed), true);
});

test('install-K: a cache-split prompt is accepted when the parts add up', () => {
  const parsed = readStandardUsage({ completion_tokens: 8, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 12 });
  assert.equal(parsed.input, 32);
  assert.equal(parsed.cached, 20);
  assert.equal(parsed.total, null);
  assert.equal(totalMatches(parsed), true, 'an omitted total is exactly input + output');
});

test('install-K: a cache split that contradicts prompt_tokens is refused, not guessed', () => {
  const parsed = readStandardUsage({ prompt_tokens: 32, completion_tokens: 8, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 99 });
  assert.equal(parsed.input, null);
  assert.equal(parsed.cached, null);
});

test('install-K: a reported total that disagrees with the parts is refused', () => {
  const parsed = readStandardUsage({ prompt_tokens: 32, completion_tokens: 8, total_tokens: 999 });
  assert.equal(totalMatches(parsed), false);
});

test('install-K: a malformed cache field refuses the whole bill instead of becoming zero', () => {
  const parsed = readStandardUsage({ completion_tokens: 8, prompt_cache_hit_tokens: 'twenty', prompt_cache_miss_tokens: 12 });
  assert.equal(parsed.input, null);
});