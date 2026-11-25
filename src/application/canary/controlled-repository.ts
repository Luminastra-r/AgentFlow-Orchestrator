import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep, dirname } from 'node:path';
import { ensure } from '../../domain/errors.js';

function git(root: string, args: readonly string[], allowFailure = false) {
  const result = spawnSync('git', [...args], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true });
  if (result.error)
    throw new Error(`GIT_SPAWN_FAILED: ${result.error.message}`);
  if (!allowFailure && result.status !== 0)
    throw new Error(`GIT_COMMAND_FAILED: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  return { status: result.status ?? 1, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

const files: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'agentflow-canary-cli', private: true, type: 'module', scripts: { test: 'node --test tests/*.test.ts' } }, null, 2) + '\n',
  'src/math.ts': [
    'export function add(left: number, right: number): number {',
    '  // INTENTIONAL CANARY BUG: subtraction instead of addition.',
    '  return left - right;',
    '}',
    '',
    'export function multiply(left: number, right: number): number {',
    '  return left * right;',
    '}',
    '',
  ].join('\n'),
  'src/format.ts': [
    'export function formatResult(label: string, value: number): string {',
    "  return `${label}: ${value}`;",
    '}',
    '',
  ].join('\n'),
  'src/cli.ts': [
    "import { add } from './math.ts';",
    "import { formatResult } from './format.ts';",
    '',
    "if (process.argv[1] === new URL(import.meta.url).pathname || process.argv[1]?.endsWith('cli.ts')) {",
    "  const left = Number(process.argv[2] ?? 2), right = Number(process.argv[3] ?? 3);",
    "  console.log(formatResult('sum', add(left, right)));",
    '}',
    '',
  ].join('\n'),
  'tests/math.test.ts': [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add, multiply } from '../src/math.ts';",
    '',
    "test('add returns the arithmetic sum', () => { assert.equal(add(2, 3), 5); });",
    "test('multiply returns the arithmetic product', () => { assert.equal(multiply(2, 3), 6); });",
    '',
  ].join('\n'),
  'README.md': '# AgentFlow Phase 4A canary CLI\n\nA controlled tiny TypeScript CLI used only for a real-DSH canary. `add` intentionally contains a bug for the write canary.\n',
};

export interface CanaryRepository {
  root: string;
  baselineCommit: string;
  allowedReadFiles: string[];
  allowedWriteFiles: string[];
}

/** Creates an independent controlled Git repository; never touches a user project. */
export function prepareControlledRepository(root: string): CanaryRepository {
  ensure(isAbsolute(root), 'CANARY_REPOSITORY', 'Canary repository root must be absolute');
  ensure(!existsSync(root), 'CANARY_REPOSITORY', 'Canary repository root must not already exist');
  mkdirSync(root, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'canary@agentflow.local']);
  git(root, ['config', 'user.name', 'AgentFlow Canary']);
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'canary baseline']);
  const baselineCommit = git(root, ['rev-parse', 'HEAD']).stdout;
  ensure(/^[a-f0-9]{40}$/.test(baselineCommit), 'CANARY_REPOSITORY', 'Baseline commit identity unavailable');
  return {
    root,
    baselineCommit,
    allowedReadFiles: ['README.md', 'package.json', 'src/math.ts', 'src/format.ts', 'src/cli.ts', 'tests/math.test.ts'],
    allowedWriteFiles: ['src/math.ts'],
  };
}

export function inspectCanaryDiff(repository: CanaryRepository) {
  const changed = git(repository.root, ['diff', '--name-only', repository.baselineCommit, '--']).stdout.split('\n').filter(Boolean);
  const untracked = git(repository.root, ['status', '--porcelain']).stdout.split('\n').filter(line => line.startsWith('??')).map(line => line.slice(3));
  const all = [...changed, ...untracked].map(path => path.split(sep).join('/')).sort();
  const outside = all.filter(path => !repository.allowedWriteFiles.includes(path));
  return { changed: all, outside, diff: git(repository.root, ['diff', repository.baselineCommit, '--']).stdout.slice(0, 262144), clean: outside.length === 0 };
}

/** Runs the repository's exact Node test command and keeps a bounded transcript. */
export function runCanaryTest(root: string, args: readonly string[] = ['--test', 'tests/math.test.ts']) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // A nested node:test runner must not inherit the outer test-child context.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_RUNNER;
  const result = spawnSync(process.execPath, [...args], { cwd: root, env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 120000 });
  return { command: `node ${args.join(' ')}`, exitCode: result.status ?? -1, stdout: (result.stdout ?? '').slice(0, 65536), stderr: (result.stderr ?? '').slice(0, 16384), passed: result.status === 0 };
}

/** Bounded before/after file identity for the canary Evidence chain. */
export function hashCanaryFiles(repository: CanaryRepository, after: boolean) {
  return repository.allowedReadFiles.map(path => ({
    path, sha256: createHash('sha256').update(readFileSync(join(repository.root, path))).digest('hex'), phase: after ? 'AFTER' as const : 'BEFORE' as const,
  }));
}

export function relativeTo(root: string, path: string): string {
  const rel = relative(root, path);
  ensure(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)), 'CANARY_REPOSITORY', 'Path escaped the canary repository');
  return rel.split(sep).join('/');
}
