import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runLiveCanary } from '../../src/application/canary/live-canary.js';

function config(overrides: Record<string, unknown> = {}) {
  const root = join(mkdtempSync(join(tmpdir(), 'af-canary-admission-')), 'repo');
  return {
    runtime: { executable: process.execPath, entry: process.execPath, dshHome: join(tmpdir(), 'unused-dsh-home'), profile: 'acp', permissionMode: 'read-only', versionProbeMs: 1000 },
    workspace: root, database: `${root}.db`, evidenceRoot: `${root}.evidence`, mode: 'READ_ONLY',
    model: { provider: 'deepseek-official', model: 'deepseek-flash', opaque: '["deepseek-official","deepseek-flash"]' },
    authorization: {
      authorization_id: 'phase4b-live', approved_provider: 'deepseek-official', approved_model: 'deepseek-flash',
      approved_model_value: '["deepseek-official","deepseek-flash"]', mode: 'READ_ONLY', allowed_tools: ['read', 'glob', 'grep'],
      allowed_paths: [root], allowed_commands: [], allow_network: false, workspace_alias: 'canary', max_live_calls: 1,
      max_estimated_units: 1, external_account_limit_reference: 'ACCOUNT_LIMIT', approved_by: 'test-owner', expires_at: '2026-12-31T00:00:00.000Z',
    },
    execute: true,
    ...overrides,
  };
}

const billing = {
  authorization_id: 'phase4b-billing', provider: 'deepseek-official', model: 'deepseek-flash', approved_model_value: '["deepseek-official","deepseek-flash"]',
  credential_route: 'API_KEY_ENV', credential_reference: 'DEEPSEEK_API_KEY', max_live_calls: 1, max_provider_requests_per_prompt: 3,
  max_prompt_bytes: 262144, max_estimated_units: 1, external_account_limit_reference: 'ACCOUNT_LIMIT', approved_by: 'test-owner',
  expires_at: '2026-12-31T00:00:00.000Z',
};

test('paid canary without a billing authorization returns pending before creating any repository', async () => {
  const result = await runLiveCanary(config()) as { status: string };
  assert.equal(result.status, 'REAL_TASK_PENDING_AUTHORIZATION');
});

test('a discovered credential alone never authorizes paid execution', async () => {
  const previous = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-only-value';
  try {
    const result = await runLiveCanary(config()) as { status: string };
    assert.equal(result.status, 'REAL_TASK_PENDING_AUTHORIZATION');
  }
  finally {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previous;
  }
});

test('billing authorization without a present credential fails closed', async () => {
  const previous = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const result = await runLiveCanary(config({ billing: { ...billing } })) as { status: string };
    assert.equal(result.status, 'BLOCKED_CREDENTIAL');
  }
  finally {
    if (previous !== undefined) process.env.DEEPSEEK_API_KEY = previous;
  }
});

test('a present credential still fails closed without an attested external account limit', async () => {
  const previous = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-only-value';
  try {
    const result = await runLiveCanary(config({ billing: { ...billing } })) as { status: string };
    assert.equal(result.status, 'BLOCKED_BUDGET_ENFORCEMENT');
  }
  finally {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previous;
  }
});
