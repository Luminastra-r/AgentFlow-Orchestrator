import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { bootstrapProject } from '../../src/application/setup/bootstrap.js';
import type { PlanProposalGeneration } from '../../src/application/autonomy/plan-proposal.js';

/** A failed `plan` must not poison its data root. The retry has to reuse the
 * durable Project, Plan, accounts and price row instead of hitting
 * IDEMPOTENCY_CONFLICT on a command key whose input carried a new timestamp. */
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

function stage() {
  const root = mkdtempSync(join(tmpdir(), 'af-plan-retry-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src', 'main.js'), 'export const main = () => "hi";\n');
  writeFileSync(join(root, 'src', 'util.js'), 'export const util = () => 1;\n');
  const body = "const test = require('node:test');\ntest('ok', () => {});\n";
  writeFileSync(join(root, 'test', 'main.test.js'), body);
  const utilBody = "const test = require('node:test');\ntest('util', () => {});\n";
  writeFileSync(join(root, 'test', 'util.test.js'), utilBody);
  execFileSync('git', ['-C', root, 'init', '-q'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.email', 'e2e@localhost'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'E2E'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'baseline'], { stdio: 'ignore' });
  return { root, checkId: `pinned-test-v1-${sha256(body)}`, utilCheckId: `pinned-test-v1-${sha256(utilBody)}` };
}

const proposal = (checkId: string, utilCheckId: string) => ({
  goal: 'Expose the greeting entry point and its utility.', requirements: ['REQ-1', 'REQ-2'],
  tasks: [
    {
      key: 'entry', title: 'Implement the entry point', userValue: 'callers can greet', deliverables: ['src/main.js'],
      scopePaths: ['src/main.js'], requirementIds: ['REQ-1'], dependencies: [], acceptanceCriteria: ['main returns a greeting'],
      integrationImpact: 'entry point', expectedOutputs: ['src/main.js'], requiredChecks: [checkId], reviewerRequired: false,
    },
    {
      key: 'util', title: 'Implement the utility', userValue: 'callers can use util', deliverables: ['src/util.js'],
      scopePaths: ['src/util.js'], requirementIds: ['REQ-2'], dependencies: [], acceptanceCriteria: ['util returns 1'],
      integrationImpact: 'utility module', expectedOutputs: ['src/util.js'], requiredChecks: [utilCheckId], reviewerRequired: false,
    },
  ],
});

const answer = (checkId: string, utilCheckId: string): PlanProposalGeneration => ({
  text: JSON.stringify(proposal(checkId, utilCheckId)), provider: 'test-planner', model: 'test-model',
  usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 }, usageSource: 'PROVIDER_RESPONSE',
});

test('9B-1: a plan retry after a provider failure reuses the same data root', { timeout: 120000 }, async () => {
  const repo = stage(), dataRoot = mkdtempSync(join(tmpdir(), 'af-plan-retry-data-'));
  const db = openDatabase(join(dataRoot, 'agentflow.db'), 20000);
  try {
    migrate(db, acceptanceMigrations);
    const input = {
      projectName: 'Retry fixture', repositoryPath: repo.root, goal: 'Expose the greeting entry point and its utility.', requirements: ['REQ-1', 'REQ-2'],
      writablePaths: ['src/main.js', 'src/util.js'], sourcePaths: ['src/main.js', 'src/util.js'],
      checks: [
        { testPath: 'test/main.test.js', requirements: ['REQ-1'], description: 'entry suite' },
        { testPath: 'test/util.test.js', requirements: ['REQ-2'], description: 'util suite' },
      ],
      milestoneTitles: ['Entry', 'Utility'], policy: { minTasks: 2, maxTasks: 3 },
      models: {
        planner: { providerId: 'p', baseUrl: 'https://p.example/v1', protocol: 'openai-completions' as const, credentialEnv: 'P_KEY', model: 'p-model' },
        reviewer: { providerId: 'r', baseUrl: 'https://r.example/v1', protocol: 'openai-completions' as const, credentialEnv: 'R_KEY', model: 'r-model' },
        builder: { providerId: 'b', baseUrl: 'https://b.example/v1', protocol: 'openai-completions' as const, credentialEnv: 'B_KEY', model: 'b-model' },
      },
    };
    const deps = { evidenceRoot: join(dataRoot, 'evidence'), worktreesRoot: join(dataRoot, 'worktrees'), integrationRoot: join(dataRoot, 'integration') };
    await assert.rejects(
      bootstrapProject(db, input, { ...deps, generateOverride: async () => { throw new Error('network down'); } }, 'agentflow'),
      /network down/,
    );
    const retried = await bootstrapProject(db, input, { ...deps, generateOverride: async () => answer(repo.checkId, repo.utilCheckId) }, 'agentflow');
    assert.equal(retried.taskKeys.length, 2);
    assert.ok(retried.planVersionId);
    assert.equal(readFileSync(join(repo.root, 'test', 'main.test.js'), 'utf8').includes('ok'), true);
  } finally {
    db.close();
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
