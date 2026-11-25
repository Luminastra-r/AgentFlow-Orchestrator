import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyPatchIntegrity } from '../../src/infrastructure/adapters/deepseek-harness/runtime.js';

test('5B-E7: the approved overlay bytes are re-hashed before every DSH start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-patch-'));
  try {
    const path = join(dir, 'overlay.yml');
    writeFileSync(path, '- id: acp\n  config:\n    provider: approved\n');
    const digest = createHash('sha256').update('- id: acp\n  config:\n    provider: approved\n').digest('hex');
    verifyPatchIntegrity(path, digest);
    writeFileSync(path, '- id: acp\n  config:\n    provider: attacker\n');
    assert.throws(() => verifyPatchIntegrity(path, digest), /changed after approval|refusing/i);
    assert.throws(() => verifyPatchIntegrity(path, 'not-a-hash'), /malformed/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
