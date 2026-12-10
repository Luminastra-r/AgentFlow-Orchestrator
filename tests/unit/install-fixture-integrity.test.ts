import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const patch = join(root, 'tests', 'fixtures', 'vendor', 'pi-ai-1.3.0.patch');

test('install-A: the pinned SDK patch keeps its exact bytes whatever the checkout settings are', () => {
  const bytes = readFileSync(patch);
  assert.equal(
    bytes.filter(byte => byte === 0x0d).length, 0,
    'the vendor patch contains CR bytes: this checkout rewrote line endings, so scripts/prepare-pi-sdk.mjs can never match its pinned sha256',
  );
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '4e1c90fd00aea42989664504668633033c1962e53c07860901edb4f72d843765');
});

test('install-A: .gitattributes stops Git from rewriting fixture line endings', () => {
  const rules = readFileSync(join(root, '.gitattributes'), 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));
  assert.ok(
    rules.some(line => /^tests\/fixtures\/\*\*\s+-text$/.test(line)),
    '.gitattributes must mark tests/fixtures/** as -text so Windows autocrlf cannot corrupt byte-pinned fixtures',
  );
});