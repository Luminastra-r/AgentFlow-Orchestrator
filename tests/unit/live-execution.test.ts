import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { classifyDshTool, decideDshPermission, parseDshModelValue, validateLiveAuthorization, type LiveDshAuthorization } from '../../src/domain/agents/live-execution.js';

const now = '2026-11-08T00:00:00.000Z';

function authorization(root: string, overrides: Partial<LiveDshAuthorization> = {}): LiveDshAuthorization {
  return validateLiveAuthorization({
    authorization_id: 'canary-auth',
    project_id: randomUUID(),
    approved_provider: 'deepseek-official',
    approved_model: 'deepseek-v4-flash',
    approved_model_value: '["deepseek-official","deepseek-v4-flash"]',
    mode: 'READ_ONLY',
    allowed_tools: ['read', 'glob', 'grep'],
    allowed_paths: [root],
    allowed_commands: [],
    allow_network: false,
    workspace_alias: 'canary',
    max_live_calls: 1,
    max_estimated_units: 1,
    external_account_limit_reference: 'ACCOUNT_LIMIT_REF',
    approved_by: 'test-owner',
    expires_at: '2026-12-31T00:00:00.000Z',
    ...overrides,
  }, now);
}

test('live authorization rejects expiry, wildcard command and relative paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'af-live-auth-'));
  assert.throws(() => authorization(root, { expires_at: '2026-11-07T00:00:00.000Z' }), /expired/);
  assert.throws(() => authorization(root, { allowed_commands: ['*'] }), /Wildcard/);
  assert.throws(() => authorization(root, { allowed_paths: ['relative/path'] }), /absolute/);
  assert.throws(() => authorization(root, { allowed_paths: [root, root] }), /unique/);
});

test('read-only policy allows reads inside the workspace and rejects outside reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'af-live-policy-'));
  mkdirSync(join(root, 'src'));
  const a = authorization(root);
  const inside = decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'call-1', observed: { title: 'read', rawInput: { path: 'src/math.ts' } } });
  assert.equal(inside.outcome, 'allow_once');
  assert.equal(inside.tool_kind, 'READ_FILE');
  const outside = decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'call-2', observed: { title: 'read', rawInput: { path: '../outside.txt' } } });
  assert.equal(outside.outcome, 'reject_once');
});

test('read-only policy rejects writes, commands, network, unknown tools and missing metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'af-live-deny-'));
  const a = authorization(root);
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'c1', observed: { title: 'write', rawInput: { path: 'src/math.ts' } } }).outcome, 'reject_once');
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'c2', observed: { title: 'pwsh', rawInput: { command: 'node --test tests/math.test.ts' } } }).outcome, 'reject_once');
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'c3', observed: { title: 'mystery', rawInput: {} } }).outcome, 'reject_once');
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'c4', observed: null }).outcome, 'reject_once');
  const network = authorization(root, { allowed_tools: ['read', 'web'], allow_network: false });
  assert.equal(decideDshPermission({ authorization: network, workspaceRoot: root, toolCallId: 'c5', observed: { title: 'web', rawInput: {} } }).outcome, 'reject_once');
  assert.equal(classifyDshTool('mcp__server_tool'), 'MCP');
});

test('controlled-write policy permits only authorized paths and exact commands', () => {
  const root = mkdtempSync(join(tmpdir(), 'af-live-write-'));
  mkdirSync(join(root, 'src'));
  const a = authorization(root, { mode: 'CONTROLLED_WRITE', allowed_tools: ['read', 'write', 'pwsh'], allowed_commands: ['node --test tests/math.test.ts'] });
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'w1', observed: { title: 'write', rawInput: { path: 'src/math.ts' } } }).outcome, 'allow_once');
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'w2', observed: { title: 'write', rawInput: { path: '../escape.ts' } } }).outcome, 'reject_once');
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'w3', observed: { title: 'pwsh', rawInput: { command: 'node --test tests/math.test.ts', cwd: root } } }).outcome, 'allow_once');
  assert.equal(decideDshPermission({ authorization: a, workspaceRoot: root, toolCallId: 'w4', observed: { title: 'pwsh', rawInput: { command: 'node -e "process.exit(1)"', cwd: root } } }).outcome, 'reject_once');
});

test('opaque DSH model values are only parsed when they encode provider and model', () => {
  assert.deepEqual(parseDshModelValue('["deepseek-official","deepseek-v4-flash"]'), { provider: 'deepseek-official', model: 'deepseek-v4-flash' });
  assert.equal(parseDshModelValue('opaque-non-json'), null);
  assert.equal(parseDshModelValue('["only-one"]'), null);
});
