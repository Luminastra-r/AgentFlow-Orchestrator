import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectCanaryDiff, prepareControlledRepository, runCanaryTest } from '../../src/application/canary/controlled-repository.js';

test('controlled canary repository starts clean, fails the seeded test, and verifies only the authorized fix', t => {
  const parent = mkdtempSync(join(tmpdir(), 'af-canary-repo-')), root = join(parent, 'repo');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repository = prepareControlledRepository(root);
  assert.match(repository.baselineCommit, /^[a-f0-9]{40}$/);
  assert.deepEqual(inspectCanaryDiff(repository).changed, []);
  const before = runCanaryTest(repository.root);
  assert.equal(before.passed, false);
  assert.match(before.stdout, /add returns the arithmetic sum/);
  const source = readFileSync(join(root, 'src/math.ts'), 'utf8').replace('return left - right;', 'return left + right;');
  writeFileSync(join(root, 'src/math.ts'), source, 'utf8');
  const diff = inspectCanaryDiff(repository);
  assert.deepEqual(diff.changed, ['src/math.ts']);
  assert.equal(diff.clean, true);
  const after = runCanaryTest(repository.root);
  assert.equal(after.passed, true, after.stderr);
});
