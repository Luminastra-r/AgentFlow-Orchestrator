import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listSourceFiles } from '../../src/application/setup/bootstrap.js';

/** The config skeleton writes `src`, so a directory must be usable as a source
 * path. Before this test the Planner bootstrap read it as a file and failed with
 * EISDIR, which made `agentflow plan` impossible on a normal repository. */
function stage(): string {
  const root = mkdtempSync(join(tmpdir(), 'af-source-paths-'));
  mkdirSync(join(root, 'src', 'nested'), { recursive: true });
  mkdirSync(join(root, 'src', 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(root, 'src', 'nested', 'b.js'), 'export const b = 2;\n');
  writeFileSync(join(root, 'src', 'node_modules', 'ignored.js'), 'nope\n');
  writeFileSync(join(root, 'src', 'empty.js'), '   ');
  writeFileSync(join(root, 'src', 'binary.js'), 'a\u0000b');
  writeFileSync(join(root, 'README.md'), '# readme\n');
  return root;
}

test('6A-1: a directory source path expands deterministically and skips vendored or binary files', () => {
  const root = stage();
  try {
    const files = listSourceFiles(root, ['src']);
    assert.deepEqual(files.map(file => file.path), ['src/a.js', 'src/nested/b.js']);
    assert.equal(files[0]!.content, 'export const a = 1;\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('6A-2: file and directory paths can be mixed, are deduplicated and honour the limit', () => {
  const root = stage();
  try {
    const mixed = listSourceFiles(root, ['README.md', 'src', './README.md']);
    assert.deepEqual(mixed.map(file => file.path), ['README.md', 'src/a.js', 'src/nested/b.js']);
    assert.equal(listSourceFiles(root, ['src'], 1).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('6A-3: a missing or non-file source path fails before any model call', () => {
  const root = stage();
  try {
    assert.throws(() => listSourceFiles(root, ['missing']), /SOURCE_PATH_MISSING|does not exist/);
    assert.throws(() => listSourceFiles(root, ['src/a.js/nested']), /SOURCE_PATH|does not exist/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
