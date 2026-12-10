// Apply the exact upstream DSH patch to the test SDK, idempotently.
//
// The patch targets files under node_modules, which normally sits *inside* this
// repository's working tree. `git -C <that directory> apply` still discovers the
// enclosing repository and resolves the patch's `a/dist/...` paths against the
// repository root, so every file is silently skipped. Apply from the working
// directory with an explicit `--directory` prefix instead.
//
// A failed git *spawn* is also reported as itself: it used to be indistinguishable
// from "the patch does not apply", which sent readers after the wrong problem.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';

const root = resolve('node_modules/@earendil-works/pi-ai');
const patch = resolve('tests/fixtures/vendor/pi-ai-1.3.0.patch');
const prefix = relative(process.cwd(), root).split('\\').join('/');

if (JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version !== '1.3.0') throw Error('Unexpected pi-ai version');
if (createHash('sha256').update(readFileSync(patch)).digest('hex') !== '4e1c90fd00aea42989664504668633033c1962e53c07860901edb4f72d843765') throw Error('DSH patch checksum mismatch: the fixture was rewritten after checkout (see .gitattributes)');

/** Runs git apply and returns stderr in the failure message instead of discarding it. */
const run = (label, args) => {
  const result = spawnSync('git', ['apply', ...(prefix ? [`--directory=${prefix}`] : []), ...args, patch], { windowsHide: true, encoding: 'utf8' });
  if (result.error) throw Error(`${label}: git could not be started (${result.error.code ?? result.error.message}); it must be on PATH to apply the pinned SDK patch`);
  if (typeof result.status !== 'number') throw Error(`${label}: git apply ended without an exit status (${result.signal ?? 'unknown signal'})`);
  return result;
};
const detail = result => String(result.stderr ?? '').trim().slice(0, 800) || `git apply exited with ${result.status}`;

if (run('SDK patch probe', ['--reverse', '--check']).status !== 0) {
  const checked = run('SDK patch preimage', ['--check']);
  if (checked.status !== 0) throw Error(`SDK patch preimage mismatch: ${detail(checked)}`);
  const applied = run('SDK patch apply', []);
  if (applied.status !== 0) throw Error(`SDK patch failed: ${detail(applied)}`);
}