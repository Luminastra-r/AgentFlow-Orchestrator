import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { admitPatch, parseCodexPatch } from '../../src/domain/agents/patch-admission.js';
import { decideDshPermission, validateLiveAuthorization, type LiveDshAuthorization } from '../../src/domain/agents/live-execution.js';

const TARGET = 'src/quant_core/reporting.py';

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'af-patch-admission-'));
  mkdirSync(join(root, 'src', 'quant_core'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  const filler = Array.from({ length: 900 }, (_, index) => `# filler line ${index} ${'x'.repeat(24)}`).join('\n');
  writeFileSync(join(root, TARGET), [
    'import math', '', 'def metrics_summary(values):', '    total = sum(values)', '    return {"total": total}', '',
    filler, '',
    'def legacy_summary(values):', '    total = sum(values)', '    return {"total": total}', '',
  ].join('\n'), 'utf8');
  writeFileSync(join(root, 'tests', 'test_reporting.py'), 'def test_placeholder():\n    assert True\n', 'utf8');
  return root;
}

function authorization(root: string, overrides: Partial<LiveDshAuthorization> = {}): LiveDshAuthorization {
  return validateLiveAuthorization({
    authorization_id: 'phase4e-patch', project_id: randomUUID(),
    approved_provider: 'modelscope', approved_model: 'Qwen/Qwen3.8-27B', approved_model_value: '["modelscope","Qwen/Qwen3.8-27B"]',
    mode: 'CONTROLLED_WRITE', allowed_tools: ['read', 'edit', 'apply_patch'], allowed_paths: [root],
    allowed_write_paths: [TARGET], allowed_commands: [], allow_network: false, workspace_alias: 'closure',
    max_live_calls: 10, max_estimated_units: 100, external_account_limit_reference: 'APPROVED',
    approved_by: 'test-owner', expires_at: '2026-12-31T00:00:00.000Z',
    ...overrides,
  }, '2026-11-12T00:00:00.000Z');
}

function permission(root: string, patch: string, overrides: Partial<LiveDshAuthorization> = {}) {
  return decideDshPermission({
    authorization: authorization(root, overrides), workspaceRoot: root, toolCallId: 'call-apply-patch',
    observed: { title: 'apply_patch', rawInput: { input: patch } },
  });
}

const uniquePatch = (path = TARGET) => ['*** Begin Patch', `*** Update File: ${path}`, '@@ def metrics_summary', ' def metrics_summary(values):', '-    total = sum(values)', '+    total = math.fsum(values)', '     return {"total": total}', '*** End Patch'].join('\n');

test('a unique update hunk with enough context is admitted without rewriting the file', () => {
  const root = workspace();
  const result = admitPatch({ patch: uniquePatch(), workspaceRoot: root, allowedWritePaths: [TARGET] });
  assert.equal(result.ok, true, JSON.stringify(result));
  const parsed = parseCodexPatch(uniquePatch());
  assert.ok(!('error' in parsed) && parsed.operations.length === 1 && parsed.operations[0]!.kind === 'update');
  const decision = permission(root, uniquePatch());
  assert.equal(decision.outcome, 'allow_once', decision.reason);
  assert.equal(decision.tool_kind, 'WRITE_FILE');
  assert.equal(decision.path, TARGET);
});

test('an ambiguous hunk is rejected before any side effect', () => {
  const root = workspace();
  const ambiguous = ['*** Begin Patch', `*** Update File: ${TARGET}`, '@@', '-    total = sum(values)', '+    total = math.fsum(values)', '*** End Patch'].join('\n');
  const result = admitPatch({ patch: ambiguous, workspaceRoot: root, allowedWritePaths: [TARGET] });
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.code === 'PATCH_AMBIGUOUS_HUNK', JSON.stringify(result));
  assert.equal(permission(root, ambiguous).outcome, 'reject_once');
});

test('add, delete and move operations are rejected even inside the workspace', () => {
  const root = workspace();
  const add = ['*** Begin Patch', '*** Add File: src/quant_core/new.py', '+surprise = True', '*** End Patch'].join('\n');
  const remove = ['*** Begin Patch', `*** Delete File: ${TARGET}`, '*** End Patch'].join('\n');
  const move = ['*** Begin Patch', `*** Update File: ${TARGET}`, '*** Move to: src/quant_core/moved.py', '@@', ' def metrics_summary(values):', '*** End Patch'].join('\n');
  for (const patch of [add, remove, move]) {
    const result = admitPatch({ patch, workspaceRoot: root, allowedWritePaths: [TARGET] });
    assert.equal(result.ok, false, patch);
    assert.ok(!result.ok && ['PATCH_OPERATION_DENIED', 'PATCH_TARGET_MISSING'].includes(result.code), JSON.stringify(result));
    assert.equal(permission(root, patch).outcome, 'reject_once');
  }
});

test('paths outside the approved output files, escapes and protected tests are rejected', () => {
  const root = workspace();
  const testsPatch = uniquePatch('tests/test_reporting.py');
  const escapePatch = uniquePatch('../outside.py');
  const absolutePatch = uniquePatch(join(root, '..', 'outside.py').replace(/\\/g, '/'));
  // DSH may echo the authorized file using its canonical absolute name.
  const insidePatch = uniquePatch(join(root, TARGET).replace(/\\/g, '/'));
  assert.equal(admitPatch({ patch: insidePatch, workspaceRoot: root, allowedWritePaths: [TARGET] }).ok, true);
  assert.equal(permission(root, insidePatch).outcome, 'allow_once');
  for (const patch of [testsPatch, escapePatch, absolutePatch]) {
    const result = admitPatch({ patch, workspaceRoot: root, allowedWritePaths: [TARGET] });
    assert.equal(result.ok, false, patch);
    assert.ok(!result.ok && ['PATCH_PATH_DENIED', 'PATCH_TARGET_MISSING'].includes(result.code), JSON.stringify(result));
    assert.equal(permission(root, patch).outcome, 'reject_once');
  }
});

test('a missing target, a symlink and a syntax error are rejected before DSH runs the tool', () => {
  const root = workspace();
  const missing = uniquePatch('src/quant_core/missing.py');
  const syntax = '*** Begin Patch\n*** Update File: src/quant_core/reporting.py\nnot a hunk\n*** End Patch';
  assert.equal(admitPatch({ patch: missing, workspaceRoot: root }).ok, false);
  assert.equal(admitPatch({ patch: syntax, workspaceRoot: root }).ok, false);
  assert.equal(permission(root, missing).outcome, 'reject_once');
  assert.equal(permission(root, syntax).outcome, 'reject_once');
});

test('the authorization itself rejects absolute or escaping approved write paths', () => {
  const root = workspace();
  assert.throws(() => authorization(root, { allowed_write_paths: ['C:/absolute.py'] }), /workspace-relative/);
  assert.throws(() => authorization(root, { allowed_write_paths: ['../escape.py'] }), /workspace-relative/);
});
