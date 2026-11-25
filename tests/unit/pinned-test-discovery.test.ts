import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeFixedCheck } from '../../src/application/autonomy/checks.js';

/** The approved check id is the file hash, and the file may live under `test/`
 * with a `.js` extension. Discovery used to scan only `tests/*.test.ts`, so a
 * normal Node project could never satisfy its own pinned check. */
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const BODY = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('pinned', () => assert.equal(1, 1));\n";

function stage(): { root: string; hash: string } {
  const root = mkdtempSync(join(tmpdir(), 'af-pinned-check-'));
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'test', 'journal.test.js'), BODY);
  return { root, hash: sha256(BODY) };
}

test('8A-1: a pinned test under test/*.test.js is found by its bytes and executed', () => {
  const { root, hash } = stage();
  try {
    const result = executeFixedCheck(`pinned-test-v1-${hash}`, [{ root, snapshotPath: 'test/journal.test.js' }]);
    assert.equal(result.supported, true);
    assert.equal(result.passed, true, result.detail);
    assert.equal(result.exitCode, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('8A-2: edited test bytes no longer satisfy the approved hash', () => {
  const { root } = stage();
  try {
    writeFileSync(join(root, 'test', 'journal.test.js'), `${BODY}// edited\n`);
    const result = executeFixedCheck(`pinned-test-v1-${sha256(BODY)}`, [{ root, snapshotPath: 'test/journal.test.js' }]);
    assert.equal(result.passed, false);
    assert.match(result.detail, /No protected test file matches/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
