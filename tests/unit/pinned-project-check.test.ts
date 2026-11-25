import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeFixedCheck, isSupportedCheck } from '../../src/application/autonomy/checks.js';
import { MINI_MATH_SOURCE, MINI_TEST_SOURCE } from '../fixtures/phase4c21-setup.js';

const FIXED_SOURCE = MINI_MATH_SOURCE.replace('return left - right;', 'return left + right;');
const testHash = createHash('sha256').update(MINI_TEST_SOURCE).digest('hex');
const checkId = `math-test-v1-${testHash}`;

function workspace(source: string, testSource = MINI_TEST_SOURCE): string {
  const root = mkdtempSync(join(tmpdir(), 'agentflow-pinned-check-'));
  mkdirSync(join(root, 'src')); mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'src', 'math.ts'), source);
  writeFileSync(join(root, 'tests', 'math.test.ts'), testSource);
  return root;
}

test('only an approved pinned check id is supported', () => {
  assert.equal(isSupportedCheck('artifact-test'), true);
  assert.equal(isSupportedCheck(checkId), true);
  assert.equal(isSupportedCheck('math-test-v1-abc'), false);
  assert.equal(isSupportedCheck('math-source-v1'), false);
});

test('the pinned project test runs the real suite against the task workspace', () => {
  const failing = executeFixedCheck(checkId, [{ root: workspace(MINI_MATH_SOURCE), snapshotPath: 'src/math.ts' }]);
  assert.equal(failing.supported, true);
  assert.equal(failing.passed, false);
  assert.equal(failing.exitCode, 1);
  const passing = executeFixedCheck(checkId, [{ root: workspace(FIXED_SOURCE), snapshotPath: 'src/math.ts' }]);
  assert.equal(passing.supported, true);
  assert.equal(passing.passed, true);
  assert.equal(passing.exitCode, 0);
  assert.match(passing.detail, /pass 2/);
});

test('a modified test file or missing workspace can never satisfy a pinned check', () => {
  const tampered = executeFixedCheck(checkId, [{ root: workspace(FIXED_SOURCE, MINI_TEST_SOURCE.replace('assert.equal(add(2, 3), 5);', 'assert.equal(add(2, 3), 4);')), snapshotPath: 'src/math.ts' }]);
  assert.equal(tampered.passed, false);
  assert.match(tampered.detail, /No protected test file matches the approved hash/);
  const missing = executeFixedCheck(checkId, [{ root: join(tmpdir(), 'agentflow-pinned-check-absent'), snapshotPath: 'src/math.ts' }]);
  assert.equal(missing.passed, false);
  assert.equal(missing.exitCode, 1);
});
