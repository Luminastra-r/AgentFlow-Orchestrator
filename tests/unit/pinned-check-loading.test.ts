import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadPinnedChecks } from '../../src/application/setup/bootstrap.js';
import { pinnedTestHash } from '../../src/application/autonomy/checks.js';

const check = (testPath: string) => ({ testPath, requirements: ['REQ-1'], description: 'acceptance suite' });

test('install-F: a check path must name an existing test file, not a directory or a typo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-checks-'));
  try {
    mkdirSync(join(dir, 'tests'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'tests', 'acceptance.test.js'), 'export const ok = true;\n');
    writeFileSync(join(dir, 'src', 'helper.test.js'), 'export const no = true;\n');

    const [loaded] = loadPinnedChecks(dir, [check('tests/acceptance.test.js')]);
    assert.match(loaded!.checkId, /^pinned-test-v1-[a-f0-9]{64}$/);
    assert.equal(loaded!.content, 'export const ok = true;\n');

    assert.throws(() => loadPinnedChecks(dir, [check('tests')]), /not a directory/);
    assert.throws(() => loadPinnedChecks(dir, [check('tests/missing.test.js')]), /existing test file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('install-F: a check the pinned executor can never select is rejected while the config is still editable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-checks-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'acceptance.test.js'), 'export const ok = true;\n');
    assert.throws(
      () => loadPinnedChecks(dir, [check('src/acceptance.test.js')]),
      /under test\/ or tests\//,
      'a file outside the scanned test roots can exist and still never satisfy a check',
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('install-F: a CRLF checkout does not change the pinned test identity', () => {
  const lf = Buffer.from('export const ok = true;\n', 'utf8');
  const crlf = Buffer.from('export const ok = true;\r\n', 'utf8');
  assert.equal(
    pinnedTestHash(crlf), pinnedTestHash(lf),
    'plan hashes the working tree while the check runs in a fresh worktree checkout; autocrlf must not break the pin',
  );
});