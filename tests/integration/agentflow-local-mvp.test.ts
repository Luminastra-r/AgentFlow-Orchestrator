import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { bootstrapProject, toAgentFlowState } from '../../src/application/setup/bootstrap.js';
import { recordLocalPlanApproval } from '../../src/application/security/local-approval.js';
import { AgentFlowConfigSchema, configSkeleton, pathsFor, toHostConfig } from '../../src/agentflow/config.js';
import { assembleProductionHost } from '../../src/host/production-host.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import type { PlanProposalGeneration } from '../../src/application/autonomy/plan-proposal.js';
import { createHash } from 'node:crypto';

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');
/** Goal/requirements are stable; only the check ids differ, and those are filled
 * in per test after the repository exists. */
const PLACEHOLDER_PROPOSAL = { goal: 'Add a greeting module and expose it through the main entry point.', requirements: ['REQ-1', 'REQ-2'] };

/**
 * 5D: the LOCAL_TRUSTED multi-model path.
 *
 * The Planner answer is supplied through the documented test seam so this runs
 * without provider credentials. Everything after it is the real code path: real
 * SQLite, real PlanVersion, real role contracts, real Host gates. Only the
 * Builder/Reviewer model calls are out of scope here (no credential on this
 * machine), which is why the MVP report is PARTIAL rather than PASS.
 */
/** The check id is derived from the pinned test bytes, so the proposal has to be
 * built after the repository exists. */
const proposalFor = (checkId: string, wiringCheckId: string) => ({
  goal: 'Add a greeting module and expose it through the main entry point.',
  requirements: ['REQ-1', 'REQ-2'],
  tasks: [
    {
      key: 'greeting', title: 'Implement the greeting module',
      userValue: 'A reusable greeting function exists.', deliverables: ['src/utils.ts'],
      scopePaths: ['src/utils.ts'], requirementIds: ['REQ-1'], dependencies: [],
      acceptanceCriteria: ['greet("x") returns a greeting containing x'],
      integrationImpact: 'adds a new module', expectedOutputs: ['src/utils.ts'],
      requiredChecks: [checkId], reviewerRequired: true,
    },
    {
      key: 'wiring', title: 'Wire the greeting into the entry point',
      userValue: 'Running the program prints the greeting.', deliverables: ['src/main.ts'],
      scopePaths: ['src/main.ts'], requirementIds: ['REQ-2'], dependencies: ['greeting'],
      acceptanceCriteria: ['main uses greet'], integrationImpact: 'changes the entry point',
      expectedOutputs: ['src/main.ts'], requiredChecks: [wiringCheckId], reviewerRequired: true,
    },
  ],
});

/** Git worktrees and SQLite keep handles briefly after close; retry instead of
 * masking a real assertion failure with an EPERM on cleanup. */
async function cleanup(...roots: string[]): Promise<void> {
  for (const root of roots) {
    for (let attempt = 0; attempt < 15; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
  }
}

function stageRepository(): { root: string; checkId: string; wiringCheckId: string } {
  const root = mkdtempSync(join(tmpdir(), 'af-mvp-repo-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src', 'main.ts'), 'export const main = (): string => "hello";\n');
  writeFileSync(join(root, 'src', 'utils.ts'), 'export const identity = <T>(value: T): T => value;\n');
  const testContent = [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { greet } from '../src/utils.js';",
    "test('greets', () => { assert.ok(greet('world').includes('world')); });",
    '',
  ].join('\n');
  writeFileSync(join(root, 'test', 'greeting.test.ts'), testContent);
  const wiringContent = [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { main } from '../src/main.js';",
    "test('main returns a string', () => { assert.equal(typeof main(), 'string'); });",
    '',
  ].join('\n');
  writeFileSync(join(root, 'test', 'main.test.ts'), wiringContent);
  const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 20000 }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'user.name', 'AgentFlow Test']);
  git(['config', 'user.email', 'agentflow@localhost']);
  git(['add', '-A']);
  git(['commit', '--no-gpg-sign', '-m', 'baseline']);
  return {
    root,
    checkId: `pinned-test-v1-${sha256Hex(testContent)}`,
    wiringCheckId: `pinned-test-v1-${sha256Hex(wiringContent)}`,
  };
}

test('5D-1: bootstrap creates a two-Task plan, roles and budgets from one Planner call', { timeout: 120000 }, async () => {
  const repo = stageRepository();
  const dataRoot = mkdtempSync(join(tmpdir(), 'af-mvp-data-'));
  try {
    const db = openDatabase(join(dataRoot, 'agentflow.db'), 20000);
    migrate(db, acceptanceMigrations);
    let calls = 0;
    const proposal = proposalFor(repo.checkId, repo.wiringCheckId);
    const generate = async (): Promise<PlanProposalGeneration> => {
      calls++;
      return { text: JSON.stringify(proposal), provider: 'test-planner', model: 'test-model', usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 }, usageSource: 'PROVIDER_RESPONSE' };
    };
    const result = await bootstrapProject(db, {
      projectName: 'MVP fixture',
      repositoryPath: repo.root,
      goal: proposal.goal,
      requirements: proposal.requirements,
      writablePaths: ['src/main.ts', 'src/utils.ts'],
      sourcePaths: ['src/main.ts', 'src/utils.ts'],
      checks: [
        { testPath: 'test/greeting.test.ts', requirements: ['REQ-1'], description: 'greeting suite' },
        { testPath: 'test/main.test.ts', requirements: ['REQ-2'], description: 'entry point suite' },
      ],
      milestoneTitles: ['Greeting module', 'Entry wiring'],
      models: {
        planner: { providerId: 'test-planner', baseUrl: 'https://planner.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_PLANNER_KEY', model: 'planner-model' },
        reviewer: { providerId: 'test-reviewer', baseUrl: 'https://reviewer.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_REVIEWER_KEY', model: 'reviewer-model' },
        builder: { providerId: 'test-builder', baseUrl: 'https://builder.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_BUILDER_KEY', model: 'builder-model' },
      },
      policy: { minTasks: 2, maxTasks: 3 },
    }, { evidenceRoot: join(dataRoot, 'evidence'), worktreesRoot: join(dataRoot, 'worktrees'), integrationRoot: join(dataRoot, 'integration'), generateOverride: generate }, 'mvp');

    assert.equal(calls, 1, 'the Planner must be called exactly once for one plan');
    assert.equal(result.taskKeys.length, 2);
    assert.equal(result.milestones.length, 2);
    assert.ok(result.planHash.length > 0);
    assert.equal(Object.keys(result.roles).length, 4);
    assert.equal(Object.keys(result.budgets).length, 4);
    assert.deepEqual(result.expectedPathsByTask.greeting, ['src/utils.ts']);

    // The Builder resolves its role route before dispatch. Its own model profile
    // must be inside the contract allow-list, or handoff ends in NO_ELIGIBLE_MODEL.
    const allowedProfiles = (roleId: string): string[] => {
      const row = db.prepare('SELECT data FROM role_contract_versions WHERE role_id = ?').get(roleId) as { data: string };
      return (JSON.parse(row.data) as { model_routing_policy: { allowed_profile_ids: string[] } }).model_routing_policy.allowed_profile_ids;
    };
    assert.deepEqual(allowedProfiles('builder'), ['test-builder-builder-model']);
    assert.deepEqual(allowedProfiles('planner'), ['test-planner-planner-model']);

    // The generated state must round-trip into a valid Host config.
    const state = toAgentFlowState(result, new Date().toISOString());
    const config = AgentFlowConfigSchema.parse({
      ...configSkeleton({ projectName: 'MVP fixture', repositoryPath: repo.root }),
      dataRoot,
      goal: proposal.goal,
      requirements: proposal.requirements,
      writablePaths: ['src/main.ts', 'src/utils.ts'],
      sourcePaths: ['src/main.ts', 'src/utils.ts'],
      checks: [
        { testPath: 'test/greeting.test.ts', requirements: ['REQ-1'], description: 'greeting suite' },
        { testPath: 'test/main.test.ts', requirements: ['REQ-2'], description: 'entry point suite' },
      ],
      milestoneTitles: ['Greeting module', 'Entry wiring'],
      acceptSharedPrincipalRisk: true,
      models: {
        planner: { providerId: 'test-planner', baseUrl: 'https://planner.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_PLANNER_KEY', model: 'planner-model' },
        reviewer: { providerId: 'test-reviewer', baseUrl: 'https://reviewer.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_REVIEWER_KEY', model: 'reviewer-model' },
        builder: { providerId: 'test-builder', baseUrl: 'https://builder.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_BUILDER_KEY', model: 'builder-model' },
      },
    });
    const hostConfig = toHostConfig(config, state);
    assert.equal(hostConfig.mode, 'LOCAL_TRUSTED');
    assert.equal(hostConfig.models.planner.model, 'planner-model');
    assert.equal(hostConfig.models.reviewer?.model, 'reviewer-model');
    assert.equal(hostConfig.models.builder.model, 'builder-model');
    assert.equal(hostConfig.worktrees.baseCommit, result.baseCommit);
    db.close();
  } finally {
    await cleanup(repo.root, dataRoot);
  }
});

test('5D-2: LOCAL_TRUSTED refuses to start without an operator approval, then passes that gate once approved', { timeout: 120000 }, async () => {
  const repo = stageRepository();
  const dataRoot = mkdtempSync(join(tmpdir(), 'af-mvp-gate-'));
  try {
    const dbPath = join(dataRoot, 'agentflow.db');
    const db = openDatabase(dbPath, 20000);
    migrate(db, acceptanceMigrations);
    const result = await bootstrapProject(db, {
      projectName: 'Gate fixture', repositoryPath: repo.root, goal: PLACEHOLDER_PROPOSAL.goal,
      requirements: PLACEHOLDER_PROPOSAL.requirements, writablePaths: ['src/main.ts', 'src/utils.ts'], sourcePaths: ['src/main.ts', 'src/utils.ts'],
      checks: [
        { testPath: 'test/greeting.test.ts', requirements: ['REQ-1'], description: 'greeting suite' },
        { testPath: 'test/main.test.ts', requirements: ['REQ-2'], description: 'entry point suite' },
      ],
      milestoneTitles: ['A', 'B'],
      models: {
        planner: { providerId: 'p', baseUrl: 'https://p.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_PLANNER_KEY', model: 'pm' },
        builder: { providerId: 'b', baseUrl: 'https://b.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_BUILDER_KEY', model: 'bm' },
      },
    }, {
      evidenceRoot: join(dataRoot, 'evidence'), worktreesRoot: join(dataRoot, 'worktrees'), integrationRoot: join(dataRoot, 'integration'),
      generateOverride: async () => ({ text: JSON.stringify(proposalFor(repo.checkId, repo.wiringCheckId)), provider: 'test-planner', model: 'pm', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, usageSource: 'PROVIDER_RESPONSE' as const }),
    }, 'gate');
    db.close();

    const config = AgentFlowConfigSchema.parse({
      ...configSkeleton({ projectName: 'Gate fixture', repositoryPath: repo.root }),
      dataRoot,
      goal: PLACEHOLDER_PROPOSAL.goal, requirements: PLACEHOLDER_PROPOSAL.requirements,
      writablePaths: ['src/main.ts', 'src/utils.ts'], sourcePaths: ['src/main.ts', 'src/utils.ts'],
      checks: [
        { testPath: 'test/greeting.test.ts', requirements: ['REQ-1'], description: 'greeting suite' },
        { testPath: 'test/main.test.ts', requirements: ['REQ-2'], description: 'entry point suite' },
      ],
      milestoneTitles: ['A', 'B'], acceptSharedPrincipalRisk: true,
      models: {
        planner: { providerId: 'p', baseUrl: 'https://p.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_PLANNER_KEY', model: 'pm' },
        builder: { providerId: 'b', baseUrl: 'https://b.example/v1', protocol: 'openai-completions', credentialEnv: 'TEST_BUILDER_KEY', model: 'bm' },
      },
    });
    const hostConfig = toHostConfig(config, toAgentFlowState(result, new Date().toISOString()));

    // The state machine approval is a separate, earlier step (it makes the
    // version active). The Host gate below is about the *operator* approval.
    {
      const { Core } = await import('../../src/application/core.js');
      const { SqliteUnitOfWork } = await import('../../src/infrastructure/persistence/sqlite/unit-of-work.js');
      const { runtime } = await import('../../src/infrastructure/runtime.js');
      const dbA = openDatabase(dbPath, 20000);
      const core = new Core(new SqliteUnitOfWork(dbA), runtime);
      const version = core.getVersion(result.planVersionId);
      core.approveVersion(version.id, version.rowVersion, version.contentHash, 'test-operator', 'test-approve');
      core.activateVersion(version.id, null, 'test-activate');
      core.refreshReadiness(version.id, 'test-ready');
      dbA.close();
    }

    // No operator approval yet: the Host must refuse before any Worker or model call.
    await assert.rejects(
      assembleProductionHost(hostConfig),
      (error: unknown) => (error as { code?: string }).code === 'LOCAL_APPROVAL_MISSING',
      'an unapproved plan must not start a Host',
    );

    // Operator approves this exact plan hash.
    const db2 = openDatabase(dbPath, 20000);
    const kernel = new (await import('../../src/application/execution/kernel.js')).ExecutionKernel(new SqliteExecutionStore(db2), (await import('../../src/infrastructure/runtime.js')).runtime);
    recordLocalPlanApproval(kernel, {
      plan_version_id: result.planVersionId, project_id: result.projectId, plan_hash: result.planHash,
      operator: 'test-operator', recorded_at: new Date().toISOString(), scope: 'PLAN_APPROVAL', mode: 'LOCAL_TRUSTED',
    });
    db2.close();

    // Approving a *different* hash must not unlock the plan.
    const db3 = openDatabase(dbPath, 20000);
    const kernel3 = new (await import('../../src/application/execution/kernel.js')).ExecutionKernel(new SqliteExecutionStore(db3), (await import('../../src/infrastructure/runtime.js')).runtime);
    const { readLocalPlanApproval } = await import('../../src/application/security/local-approval.js');
    assert.equal(readLocalPlanApproval(kernel3, result.planVersionId, result.planHash).valid, true);
    assert.equal(readLocalPlanApproval(kernel3, result.planVersionId, 'f'.repeat(64)).valid, false);
    db3.close();

    // With approval in place the gate is satisfied; the next blocker is the
    // missing provider credential, not the approval.
    process.env.TEST_PLANNER_KEY = 'placeholder';
    process.env.TEST_BUILDER_KEY = 'placeholder';
    const paths = pathsFor(config);
    await assert.rejects(
      assembleProductionHost(hostConfig),
      (error: unknown) => {
        const code = (error as { code?: string }).code ?? '';
        return code !== 'LOCAL_APPROVAL_MISSING';
      },
      'after approval the Host must move past the approval gate',
    );
    void paths;
    delete process.env.TEST_PLANNER_KEY;
    delete process.env.TEST_BUILDER_KEY;
  } finally {
    await cleanup(repo.root, dataRoot);
  }
});

test('5D-3: a locally approved plan hash is bound to content, not to the approval time', async () => {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'af-mvp-hash-')), 'hash.db'), 20000);
  migrate(db, acceptanceMigrations);
  try {
    const kernel = new (await import('../../src/application/execution/kernel.js')).ExecutionKernel(new SqliteExecutionStore(db), (await import('../../src/infrastructure/runtime.js')).runtime);
    const planVersionId = '11111111-1111-4111-8111-111111111111';
    recordLocalPlanApproval(kernel, { plan_version_id: planVersionId, project_id: '22222222-2222-4222-8222-222222222222', plan_hash: 'a'.repeat(64), operator: 'op', recorded_at: new Date().toISOString(), scope: 'PLAN_APPROVAL', mode: 'LOCAL_TRUSTED' });
    const { readLocalPlanApproval } = await import('../../src/application/security/local-approval.js');
    assert.equal(readLocalPlanApproval(kernel, planVersionId, 'a'.repeat(64)).valid, true);
    assert.equal(readLocalPlanApproval(kernel, planVersionId, 'b'.repeat(64)).valid, false);
    assert.equal(readLocalPlanApproval(kernel, '33333333-3333-4333-8333-333333333333', 'a'.repeat(64)).valid, false);
    // Re-approving the same hash is idempotent, not a second record.
    const again = recordLocalPlanApproval(kernel, { plan_version_id: planVersionId, project_id: '22222222-2222-4222-8222-222222222222', plan_hash: 'a'.repeat(64), operator: 'op', recorded_at: new Date().toISOString(), scope: 'PLAN_APPROVAL', mode: 'LOCAL_TRUSTED' });
    assert.equal(again.fresh, false);
  } finally { db.close(); }
});

test('5D-4: LOCAL_TRUSTED requires the shared-principal acknowledgement', async () => {
  const { assertConfigConsistency } = await import('../../src/host/config.js');
  const base = {
    mode: 'LOCAL_TRUSTED' as const, acceptSharedPrincipalRisk: false,
    dbPath: 'x', directory: 'x', evidenceRoot: 'x', workspaceRoot: 'x',
    projectId: '11111111-1111-4111-8111-111111111111', planId: '22222222-2222-4222-8222-222222222222',
    workspaceAlias: 'closure', roles: {}, budgets: {},
    worktrees: { repositoryRoot: 'x', root: 'x', baseCommit: 'x', expectedPathsByTask: {} },
    integration: { root: 'x', branch: 'b', check: { executable: 'x', args: [], timeoutMs: 1 } },
    formal: { contract: {}, coverage: {}, policy: {} },
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 1, maxAttemptsPerTask: 1 },
    planning: { mode: 'APPROVED_PLAN_REUSE' as const, replanFromGeneration: 1 },
    maxConcurrentTasks: 1,
    runtime: { executable: 'x', entry: 'x', dshHome: 'x', profile: 'acp' as const, permissionMode: 'read-only' as const, versionProbeMs: 1000 },
    models: {
      planner: { providerId: 'p', baseUrl: 'https://p', protocol: 'openai-completions' as const, credentialEnv: 'P_KEY', model: 'm' },
      builder: { providerId: 'b', baseUrl: 'https://b', protocol: 'openai-completions' as const, credentialEnv: 'B_KEY', model: 'm' },
    },
    egress: { budgetPolicy: 'MONITOR_ONLY' as const, limits: { maxProviderRequestsPerPrompt: 1, maxProviderRequestsPerAttempt: 1, maxProviderRequestsPerTask: 1, maxProviderRequestsPerRun: 1, maxOutputTokensPerRequest: 1 }, retryMaxAttempts: 0 },
    night: { timezone: 'Asia/Shanghai', start: '00:00', end: '23:59' },
    control: { statusPath: 'x', lockPath: 'x', reportPath: 'x' },
    approval: { mode: 'LOCAL' as const, requireReceipt: true },
  };
  assert.throws(() => assertConfigConsistency(base as never), (error: unknown) => (error as { code?: string }).code === 'HOST_CONFIG_INVALID');
  assert.doesNotThrow(() => assertConfigConsistency({ ...base, acceptSharedPrincipalRisk: true } as never));
  // ISOLATED without a Worker/boundary is also refused.
  assert.throws(() => assertConfigConsistency({ ...base, mode: 'ISOLATED', acceptSharedPrincipalRisk: true } as never), (error: unknown) => (error as { code?: string }).code === 'HOST_CONFIG_INVALID');
});
void readFileSync;
void SqliteUnitOfWork;
