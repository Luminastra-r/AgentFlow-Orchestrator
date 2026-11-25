import assert from 'node:assert/strict';
import test from 'node:test';
import { assessAcceptanceFreshness } from '../../src/agentflow/acceptance-freshness.js';
import { configSkeleton, missingModelCredentials } from '../../src/agentflow/config.js';

const HEAD = 'a'.repeat(40);
const integration = { state: 'ACCEPTED', integrationRoot: '/repo/integration', head: HEAD, tree: 'b'.repeat(40), formalStatus: 'READY_FOR_HUMAN_ACCEPTANCE' };
const ready = (git: (root: string, args: readonly string[]) => string) =>
  assessAcceptanceFreshness({ state: 'READY_FOR_HUMAN_ACCEPTANCE', integration, git });

test('7A-1: a READY snapshot whose integration commit is unchanged and clean stays current', () => {
  const result = ready((_root, args) => (args[0] === 'rev-parse' ? HEAD : ''));
  assert.equal(result.freshness, 'CURRENT');
  assert.equal(result.currentState, 'READY_FOR_HUMAN_ACCEPTANCE');
});

test('7A-2: a later commit or an edited tracked file makes the acceptance snapshot stale', () => {
  const moved = ready((_root, args) => (args[0] === 'rev-parse' ? 'c'.repeat(40) : ''));
  assert.equal(moved.freshness, 'STALE');
  assert.equal(moved.currentState, 'READY_STALE');
  assert.match(moved.reasons.join(' '), /HEAD moved/);

  const dirty = ready((_root, args) => (args[0] === 'rev-parse' ? HEAD : ' M src/journal.js'));
  assert.equal(dirty.freshness, 'STALE');
  assert.equal(dirty.currentState, 'READY_STALE');
  assert.match(dirty.reasons.join(' '), /src\/journal\.js/);
});

test('7A-3: an unverifiable snapshot is unknown rather than READY', () => {
  assert.equal(ready(() => { throw new Error('git missing'); }).freshness, 'UNKNOWN');
  assert.equal(ready(() => { throw new Error('git missing'); }).currentState, 'READY_UNVERIFIED');
  const noIntegration = assessAcceptanceFreshness({ state: 'READY_FOR_HUMAN_ACCEPTANCE', integration: null });
  assert.equal(noIntegration.freshness, 'UNKNOWN');
  assert.equal(noIntegration.currentState, 'READY_UNVERIFIED');
  assert.equal(assessAcceptanceFreshness({ state: 'RUNNING', integration }).freshness, 'NOT_APPLICABLE');
});

test('7A-4: plan refuses to write anything when a role credential is missing', () => {
  const config = configSkeleton();
  assert.deepEqual(missingModelCredentials(config, {}).map(entry => `${entry.role}:${entry.credentialEnv}`), [
    'planner:OPENAI_API_KEY', 'reviewer:OPENAI_API_KEY', 'builder:DEEPSEEK_API_KEY',
  ]);
  assert.deepEqual(missingModelCredentials(config, { OPENAI_API_KEY: 'set', DEEPSEEK_API_KEY: 'set' }), []);
  assert.deepEqual(
    missingModelCredentials({ ...config, models: { ...config.models, reviewer: { ...config.models.builder, model: 'review-model' } } }, { OPENAI_API_KEY: 'set' })
      .map(entry => `${entry.role}:${entry.credentialEnv}`),
    ['reviewer:DEEPSEEK_API_KEY', 'builder:DEEPSEEK_API_KEY'],
  );
});
