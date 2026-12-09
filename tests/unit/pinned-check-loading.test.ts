import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadPinnedChecks } from '../../src/application/setup/bootstrap.js';

const check = (testPath: string) => ({ testPath, requirements: ['REQ-1'], description: 'acceptance suite' });

test('install-F: a check path must name an existing test file, not a directory or a typo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-checks-'));
  try {
    writeFileSync(join(dir, 'acceptance.test.js'), 'export const ok = true;\n');
    mkdirSync(join(dir, 'test'));

    const [loaded] = loadPinnedChecks(dir, [check('acceptance.test.js')]);
    assert.match(loaded!.checkId, /^pinned-test-v1-[a-f0-9]{64}$/);
    assert.equal(loaded!.content, 'export const ok = true;\n');

    assert.throws(() => loadPinnedChecks(dir, [check('test')]), /not a directory/);
    assert.throws(() => loadPinnedChecks(dir, [check('missing.test.js')]), /existing test file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});