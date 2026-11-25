import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/persistence/sqlite/unit-of-work.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { Core } from '../../src/application/core.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import { SetupDeclarationAdapter } from './phase3b3-setup.js';
import type { PlanVersion } from '../../src/domain/models.js';

/** The single pre-registered task project. The Agent may never rewrite these bytes. */
export const MINI_MATH_SOURCE = `export function add(left: number, right: number): number {
  // INTENTIONAL TASK BUG: subtraction instead of addition.
  return left - right;
}

export function multiply(left: number, right: number): number {
  return left * right;
}
`;
export const MINI_CLI_SOURCE = `import { add, multiply } from './math.ts';

const [left, right, op] = process.argv.slice(2).map(value => Number(value));
if (op === 'add') console.log(add(left!, right!));
else if (op === 'multiply') console.log(multiply(left!, right!));
else process.exit(2);
`;
export const MINI_TEST_SOURCE = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add, multiply } from '../src/math.ts';

test('add returns the arithmetic sum', () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-2, 3), 1);
  assert.equal(add(0, 0), 0);
});

test('multiply returns the arithmetic product', () => {
  assert.equal(multiply(2, 3), 6);
});
`;
export const MINI_PACKAGE_SOURCE = `{
  "name": "mini-math-cli",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests/math.test.ts"
  }
}
`;
export const MINI_README_SOURCE = `# mini-math-cli

Run \`npm test\` to execute the pinned arithmetic tests.

Usage: \`node src/cli.ts LEFT RIGHT add|multiply\`
`;
export const PHASE4C21_OPAQUE_MODEL = '["modelscope","Qwen/Qwen3.8-27B"]';
export const PHASE4C21_PROVIDER = 'modelscope';
export const PHASE4C21_MODEL = 'Qwen/Qwen3.8-27B';
export const PHASE4C21_BASE_URL = 'https://api-inference.modelscope.cn/v1';
export const PHASE4C21_CREDENTIAL_ENV = 'MODELSCOPE_API_KEY';
export const PHASE4C21_REQUIREMENT = 'R1 — Fix the arithmetic defect in the checked-out repository. src/math.ts exports add(left, right), which currently returns left - right. Change add so it returns left + right. Only src/math.ts may be modified; do not modify tests/math.test.ts, package.json, src/cli.ts or README.md. Read src/math.ts with the read tool, then use the edit tool to replace the incorrect return expression. Do not run shell commands. Acceptance: add(2,3) must return 5, add(-2,3) must return 1, add(0,0) must return 0, multiply must not regress, and the pinned test suite must pass.';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

export interface Phase4C21Setup {
  readonly directory: string; readonly dbPath: string; readonly workspaceRoot: string; readonly evidenceRoot: string;
  readonly repoRoot: string; readonly worktreesRoot: string; readonly integrationRoot: string; readonly integrationBranch: string; readonly dshHome: string;
  readonly projectId: string; readonly planId: string; readonly version: PlanVersion; readonly taskId: string; readonly taskKey: string;
  readonly profileId: string; readonly roles: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>; readonly budgets: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>;
  readonly baseCommit: string; readonly checkId: string; readonly testFileHash: string; readonly baselineSourceHash: string;
  readonly contract: Record<string, unknown>; readonly coverage: Record<string, unknown>; readonly policy: Record<string, unknown>;
  readonly integration: { root: string; branch: string; check: { executable: string; args: string[]; timeoutMs: number } };
  close(): void;
}

export async function setupPhase4C21(options: { builderModel?: string } = {}): Promise<Phase4C21Setup> {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-4c21-')), dbPath = join(directory, 'core.db'), workspaceRoot = join(directory, 'workspace'), evidenceRoot = join(directory, 'evidence');
  mkdirSync(workspaceRoot); mkdirSync(evidenceRoot);
  const db = openDatabase(dbPath, 20000); migrate(db); migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot));
  const budget = new BudgetService(kernel, evidence);
  const project = core.createProject({ name: 'mini-math-cli', repositoryPath: join(directory, 'mini-math-cli') }, 'phase4c21-project');
  const plan = core.createPlan(project.id, 'Phase 4C-2.1 formal plan', 'phase4c21-plan');

  const checkId = `math-test-v1-${sha256(MINI_TEST_SOURCE)}`;
  const baselineSourceHash = sha256(MINI_MATH_SOURCE);
  const contract = {
    projectId: project.id, version: 1, originalGoalReference: 'phase4c2.1-real-modelscope-task', goalStatement: 'Fix the add() defect through the formal AgentFlow host and original Task Gate',
    inScope: ['src/math.ts'], outOfScope: ['tests/math.test.ts', 'package.json', 'src/cli.ts', 'README.md'],
    requiredDeliverables: ['fixed-math-source'], milestoneRequirements: ['FIX'],
    integrationRequirements: ['RUN_TESTS'], finalAcceptanceCriteria: ['FIXED_ADD'],
    requiredToolCapabilities: [], workflowPolicyReference: 'phase4c21-workflow', workspacePolicyReference: 'phase4c21-workspace',
    budgetPolicyReference: 'phase4c21-budget', securityPolicyReference: 'phase4c21-security',
    humanFinalApprovalRequired: true, supersedesReference: null,
  };
  const coverage = {
    projectId: project.id,
    criteria: (['FIXED_ADD', 'RUN_TESTS'] as const).map(criterion => ({
      criterion, taskKeys: ['math'], artifacts: [{ taskKey: 'math', snapshotPath: 'src/math.ts' }], checks: [{ taskKey: 'math', checkId }],
    })),
  };
  const policy = {
    projectId: project.id,
    integrationChecks: [{ id: 'integration-evidence-v1', criterion: 'RUN_TESTS' }, { id: 'math-source-v1', criterion: 'FIXED_ADD' }],
    deliverables: [{ name: 'fixed-math-source', paths: ['src/math.ts'] }],
    milestones: [{ key: 'FIX', taskKeys: ['math'], criteria: [{ criterion: 'add returns the sum', coverageCriteria: ['FIXED_ADD'] }] }],
  };
  const contractSnap = {
    expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION'] as string[], requiredOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION'],
    minimumSuccessfulOperations: { AGENT_DISPATCH: 1, MODEL_INVOCATION: 3 }, maximumOperationCount: 30,
    requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: 1,
    completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
    inputManifest: [{ id: 'math-source-baseline', contentHash: baselineSourceHash }],
  };
  const snapshot = {
    requirements: [
      PHASE4C21_REQUIREMENT,
      'delivery-contract-sha256:' + runtime.hash(contract),
      'delivery-coverage-sha256:' + runtime.hash(coverage),
      'delivery-formal-policy-sha256:' + runtime.hash(policy),
    ],
    tasks: [{
      key: 'math', title: 'Fix add() in src/math.ts so it returns the arithmetic sum', requirementIds: [PHASE4C21_REQUIREMENT],
      expectedOutputs: ['src/math.ts'], requiredChecks: [checkId], reviewerRequired: true, executionContract: contractSnap,
    }],
    dependencies: [],
    milestones: [{ key: 'FIX', title: 'add() defect fixed', criteria: ['add returns the sum'], taskKeys: ['math'] }],
  };
  const version = core.createVersion(plan.id, null, snapshot as never, 'phase4c21-version');
  core.approveVersion(version.id, version.rowVersion, version.contentHash, 'owner', 'phase4c21-approval');
  core.activateVersion(version.id, null, 'phase4c21-activate');
  core.refreshReadiness(version.id, 'phase4c21-ready');
  const tasks = core.tasks(version.id), task = tasks.find(item => item.spec.key === 'math');
  if (!task) throw new Error('PHASE4C21_TASK_MISSING');

  // The only source of the worktree baseline is a fresh temporary repository.
  const repoRoot = join(directory, 'mini-math-cli'); mkdirSync(join(repoRoot, 'src'), { recursive: true }); mkdirSync(join(repoRoot, 'tests'));
  writeFileSync(join(repoRoot, 'src', 'math.ts'), MINI_MATH_SOURCE);
  writeFileSync(join(repoRoot, 'src', 'cli.ts'), MINI_CLI_SOURCE);
  writeFileSync(join(repoRoot, 'tests', 'math.test.ts'), MINI_TEST_SOURCE);
  writeFileSync(join(repoRoot, 'package.json'), MINI_PACKAGE_SOURCE);
  writeFileSync(join(repoRoot, 'README.md'), MINI_README_SOURCE);
  const git = (args: readonly string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
  git(['init', '-b', 'main']);
  // The pinned test hash must match the bytes the worktree checks out, so the
  // fixture repository never rewrites line endings.
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.eol', 'lf']);
  git(['add', '-A']);
  git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'initial mini-math-cli with a pre-registered test suite']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const worktreesRoot = join(directory, 'worktrees'); mkdirSync(worktreesRoot);
  const integrationRoot = join(directory, 'integration'), integrationBranch = 'agentflow-integration/main';
  git(['worktree', 'add', '-b', integrationBranch, integrationRoot, baseCommit]);
  const dshHome = join(directory, 'dsh-home'); mkdirSync(dshHome);

  const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
  await registry.registerAdapter(new SetupDeclarationAdapter());
  const aliases = ['closure', 'wt-math'];
  const profile = registry.registerProfile({
    agentId: 'builder', agentName: 'ModelScope Qwen Builder', adapterType: 'deepseek-harness', contractVersion: '1', runtimeProfile: 'autonomy',
    defaultModel: options.builderModel ?? PHASE4C21_OPAQUE_MODEL, agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission'],
    permissionScope: { projectIds: [project.id], workspaceAliases: aliases, allowPathDisclosure: true, readArtifacts: true },
    concurrencyLimit: 1, timeoutPolicy: { requestMs: 300000, cancelMs: 10000 }, enabled: true,
  }, 'phase4c21-profile');
  const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
    const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
    const contract_ = registry.registerRoleContract(defaultRoleContractConfig(type, {
      project_id: project.id, role_id, permission_scope: { task_ids: tasks.map(item => item.id), workspace_aliases: aliases, read_roots: [workspaceRoot, worktreesRoot], write_roots: type === 'BUILDER' ? [worktreesRoot] : [] },
      execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
      model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: ['fake'], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
      escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 20 },
      context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
    }), `phase4c21-role-${role_id}`);
    return [role_id, contract_.id];
  })) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  budget.createPricing({ provider: 'provider', modelId: PHASE4C21_OPAQUE_MODEL, currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 1, outputPrice: 1, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(), pricingVersion: 'phase4c21-price' }, 'phase4c21-price');
  const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10000000, reservationLimit: 10000000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, 'phase4c21-project-budget');
  const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [role, budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: role, parentId: projectAccount.id, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10000000, reservationLimit: 10000000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, `phase4c21-budget-${role}`).id])) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  return {
    directory, dbPath, workspaceRoot, evidenceRoot, repoRoot, worktreesRoot, integrationRoot, integrationBranch, dshHome,
    projectId: project.id, planId: plan.id, version, taskId: task.id, taskKey: 'math',
    profileId: profile.id, roles, budgets, baseCommit, checkId, testFileHash: sha256(readFileSync(join(repoRoot, 'tests', 'math.test.ts'))), baselineSourceHash,
    contract, coverage, policy,
    integration: { root: integrationRoot, branch: integrationBranch, check: { executable: process.execPath, args: ['--test', 'tests/math.test.ts'], timeoutMs: 15000 } },
    close: () => db.close(),
  };
}
