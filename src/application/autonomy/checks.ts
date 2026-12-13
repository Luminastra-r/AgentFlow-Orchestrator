import { join } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Script } from 'node:vm';
import { z } from 'zod';

export interface FixedCheckFile { readonly root: string; readonly snapshotPath: string }
export interface FixedCheckResult { readonly supported: boolean; readonly passed: boolean; readonly exitCode: number; readonly detail: string }
/** `pinned-test-v1-<sha256>` selects a protected test file by its bytes;
 * `math-test-v1-<sha256>` is the Phase 4C-2.1 spelling of the same contract. */
const PINNED_TEST = /^(?:pinned-test|math-test)-v1-([a-f0-9]{64})$/;
/** A nested test-runner marker must never turn the pinned suite into a no-op. */
export function cleanTestEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  delete env.NODE_V8_COVERAGE;
  // Model credentials belong to the host, including when it starts a
  // project-wide test suite after the individual step checks.
  for (const name of (env.AGENTFLOW_MODEL_CREDENTIAL_NAMES ?? '').split(',')) {
    if (name) delete env[name];
  }
  delete env.AGENTFLOW_MODEL_CREDENTIAL_NAMES;
  return env;
}
export const supportedChecks: readonly string[] = ['artifact-test'];
/** A pinned project test is selected by the approved check id, not by Agent input. */
export function isSupportedCheck(checkId: string): boolean {
  return supportedChecks.includes(checkId) || PINNED_TEST.test(checkId);
}
/** Locate protected test files whose current bytes still equal the approved hash.
 * The Agent never names the command: the approved check id carries the hash.
 * A pinned check is a repository test file, not a fixed TypeScript layout: walk
 * `test/` and `tests/` for any common test-runner file name and select by bytes. */
const TEST_FILE = /\.(test|spec)\.(ts|js|mjs|cjs)$/;
const TEST_ROOTS = ['test', 'tests'] as const;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

/** Every protected test file under the repository's test roots, in stable order. */
export function testFilesUnder(root: string): string[] {
  const found: string[] = [];
  const walk = (relative: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try { entries = readdirSync(join(root, relative), { withFileTypes: true }); }
    catch { return; }
    for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(child, depth + 1);
      } else if (entry.isFile() && TEST_FILE.test(entry.name)) found.push(child);
    }
  };
  for (const dir of TEST_ROOTS) walk(dir, 0);
  return found;
}
/** Line endings are a checkout detail, not test identity. `plan` hashes the file it
 * reads from the working tree, while the check later runs against a fresh Git
 * worktree checkout; on a machine with `core.autocrlf=true` those bytes differ, so
 * an approved pin could never be selected on Windows. Hash a canonical text form. */
export function pinnedTestHash(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n')).digest('hex');
}
export function pinnedTestFiles(root: string, hash: string): string[] {
  return testFilesUnder(root).filter(path => {
    try { return pinnedTestHash(readFileSync(join(root, path))) === hash; }
    catch { return false; }
  });
}
/** Whether a configured `checks[].testPath` can ever be selected by the pinned-test
 * executor: it must live under a scanned test root and use a test-runner file name.
 * A path outside those roots is accepted by the config schema and by `plan`, but no
 * Task could ever pass its check, so it has to be rejected while the user can still
 * fix the config. */
export function isPinnableTestPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return TEST_ROOTS.some(root => normalized.startsWith(`${root}/`)) && TEST_FILE.test(normalized);
}
/** Deterministic, in-process checks only. No shell, no arbitrary code execution:
 * `.js`/`.cjs` source is compiled, never run; JSON fields are read as data.
 * A pinned check runs every pre-approved test file whose bytes match the hash
 * embedded in the approved Task spec. */
export function executeFixedCheck(checkId: string, files: readonly FixedCheckFile[]): FixedCheckResult {
  const pinned = PINNED_TEST.exec(checkId)?.[1];
  if (pinned) {
    const root = files[0]?.root;
    if (!root)
      return { supported: true, passed: false, exitCode: 2, detail: 'No task workspace root was supplied for the pinned project test' };
    const matched = pinnedTestFiles(root, pinned);
    if (!matched.length)
      return { supported: true, passed: false, exitCode: 1, detail: `No protected test file matches the approved hash ${pinned}` };
    const run = spawnSync(process.execPath, ['--test', ...matched], { cwd: root, timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8', env: cleanTestEnv() });
    if (run.error || run.signal)
      return { supported: true, passed: false, exitCode: 2, detail: `Pinned test could not be confirmed finished: ${run.error?.message ?? String(run.signal)}` };
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 2000);
    return { supported: true, passed: run.status === 0, exitCode: run.status ?? 2, detail: output || `node --test exited ${run.status}` };
  }
  if (checkId !== 'artifact-test') return { supported: false, passed: false, exitCode: 2, detail: 'No deterministic executor' };
  const reasons: string[] = [];
  for (const file of files) {
    try {
      const artifact = z.object({ inputId: z.string(), inputHash: z.string(), output: z.string().optional(), name: z.string().optional(), source: z.string().optional() }).parse(JSON.parse(readFileSync(join(file.root, file.snapshotPath), 'utf8')));
      if (artifact.name && artifact.source && /\.(c?js)$/.test(artifact.name)) new Script(artifact.source, { filename: artifact.name });
    } catch (error) { reasons.push(`${file.snapshotPath}: ${error instanceof Error ? error.message : 'invalid artifact'}`.slice(0, 300)); }
  }
  if (!files.length) reasons.push('No artifacts to check');
  return { supported: true, passed: reasons.length === 0, exitCode: reasons.length ? 1 : 0, detail: reasons.join('; ') };
}
