import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
import { reviewPlanGranularity } from '../../src/application/autonomy/planning.js';
import { SetupDeclarationAdapter } from './phase3b3-setup.js';
import type { PlanVersion } from '../../src/domain/models.js';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

export const PHASE4C3A_PROVIDER = 'modelscope';
export const PHASE4C3A_MODEL = 'Qwen/Qwen3.8-27B';
export const PHASE4C3A_OPAQUE_MODEL = '["modelscope","Qwen/Qwen3.8-27B"]';
export const PHASE4C3A_BASE_URL = 'https://api-inference.modelscope.cn/v1';
export const PHASE4C3A_CREDENTIAL_ENV = 'MODELSCOPE_API_KEY';

export const MINI_TASK_MODEL_SOURCE = `export const PRIORITIES = ['low', 'normal', 'high'] as const;
export type Priority = (typeof PRIORITIES)[number];
export type Status = 'open' | 'done';

export interface Task {
  id: string;
  title: string;
  priority: Priority;
  status: Status;
  createdAt: string;
}

export function createTask(id: string, title: string, priority: Priority, createdAt: string): Task {
  throw new Error('NOT_IMPLEMENTED: createTask');
}

export function parsePriority(value: string | undefined): Priority {
  throw new Error('NOT_IMPLEMENTED: parsePriority');
}

export function parseStatus(value: string | undefined): Status | null {
  throw new Error('NOT_IMPLEMENTED: parseStatus');
}
`;
export const MINI_TASK_STORE_SOURCE = `import type { Task } from './model.ts';

export interface Store {
  readonly path: string;
}

export function openStore(path: string): Store {
  return { path };
}

export function loadTasks(store: Store): Task[] {
  throw new Error('NOT_IMPLEMENTED: loadTasks');
}

export function saveTasks(store: Store, tasks: readonly Task[]): void {
  throw new Error('NOT_IMPLEMENTED: saveTasks');
}
`;
export const MINI_TASK_COMMANDS_SOURCE = `import type { Task } from './model.ts';
import type { Store } from './store.ts';

export function addTask(store: Store, input: { id: string; title: string; priority: string; createdAt: string }): Task {
  throw new Error('NOT_IMPLEMENTED: addTask');
}

export function listTasks(store: Store, filter?: { status?: string }): Task[] {
  throw new Error('NOT_IMPLEMENTED: listTasks');
}

export function completeTask(store: Store, id: string): Task {
  throw new Error('NOT_IMPLEMENTED: completeTask');
}
`;
export const MINI_TASK_CLI_SOURCE = `import { openStore } from './store.ts';
import { addTask, completeTask, listTasks } from './commands.ts';

/** Returns the text the CLI prints for one invocation. */
export function runCli(argv: readonly string[], dataPath: string): string {
  throw new Error('NOT_IMPLEMENTED: runCli');
}
`;
export const MINI_TASK_TEST_STORE = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTask, parsePriority, parseStatus } from '../src/model.ts';
import { loadTasks, openStore, saveTasks } from '../src/store.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'mini-task-cli-'));

test('createTask builds an open task with the requested priority', () => {
  const task = createTask('t1', 'Write report', 'high', '2026-01-01T00:00:00.000Z');
  assert.deepEqual(task, { id: 't1', title: 'Write report', priority: 'high', status: 'open', createdAt: '2026-01-01T00:00:00.000Z' });
  assert.throws(() => createTask('t2', '   ', 'low', '2026-01-01T00:00:00.000Z'), /TITLE/);
  assert.throws(() => createTask('t3', 'x', 'urgent' as never, '2026-01-01T00:00:00.000Z'), /PRIORITY/);
});

test('parsePriority and parseStatus reject unknown values', () => {
  assert.equal(parsePriority('high'), 'high');
  assert.equal(parsePriority(undefined), 'normal');
  assert.throws(() => parsePriority('urgent'), /PRIORITY/);
  assert.equal(parseStatus('done'), 'done');
  assert.equal(parseStatus(undefined), null);
  assert.throws(() => parseStatus('closed'), /STATUS/);
});

test('loadTasks returns an empty list for a missing file and save/load round-trips', () => {
  const store = openStore(join(dir(), 'tasks.json'));
  assert.deepEqual(loadTasks(store), []);
  const tasks = [createTask('t1', 'A', 'low', '2026-01-01T00:00:00.000Z')];
  saveTasks(store, tasks);
  assert.deepEqual(loadTasks(store), tasks);
});

test('a corrupt store is reported and never overwritten', () => {
  const path = join(dir(), 'tasks.json');
  writeFileSync(path, '{ not json');
  const store = openStore(path);
  assert.throws(() => loadTasks(store), /CORRUPT_STORE/);
  assert.equal(readFileSync(path, 'utf8'), '{ not json');
  assert.throws(() => saveTasks(store, []), /CORRUPT_STORE/);
  assert.equal(readFileSync(path, 'utf8'), '{ not json');
});
`;
export const MINI_TASK_TEST_COMMANDS = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTasks, openStore } from '../src/store.ts';
import { addTask, completeTask, listTasks } from '../src/commands.ts';

const store = () => openStore(join(mkdtempSync(join(tmpdir(), 'mini-task-cli-')), 'tasks.json'));

test('addTask persists a new task with its priority', () => {
  const s = store();
  const task = addTask(s, { id: 't1', title: 'Ship feature', priority: 'high', createdAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(task.id, 't1');
  assert.equal(task.priority, 'high');
  assert.equal(task.status, 'open');
  assert.deepEqual(loadTasks(s), [task]);
  addTask(s, { id: 't2', title: 'Write docs', priority: 'low', createdAt: '2026-01-02T00:00:00.000Z' });
  assert.equal(loadTasks(s).length, 2);
});

test('listTasks returns every task and filters by status', () => {
  const s = store();
  addTask(s, { id: 't1', title: 'One', priority: 'normal', createdAt: '2026-01-01T00:00:00.000Z' });
  addTask(s, { id: 't2', title: 'Two', priority: 'normal', createdAt: '2026-01-01T00:00:00.000Z' });
  completeTask(s, 't2');
  assert.equal(listTasks(s).length, 2);
  assert.deepEqual(listTasks(s, { status: 'open' }).map(task => task.id), ['t1']);
  assert.deepEqual(listTasks(s, { status: 'done' }).map(task => task.id), ['t2']);
  assert.throws(() => listTasks(s, { status: 'closed' }), /STATUS/);
});

test('completeTask marks a task done and persists it', () => {
  const s = store();
  addTask(s, { id: 't1', title: 'One', priority: 'normal', createdAt: '2026-01-01T00:00:00.000Z' });
  const done = completeTask(s, 't1');
  assert.equal(done.status, 'done');
  assert.equal(loadTasks(s)[0]!.status, 'done');
  assert.throws(() => completeTask(s, 'missing'), /TASK_NOT_FOUND/);
});
`;
export const MINI_TASK_TEST_CLI = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCli } from '../src/cli.ts';

const dataPath = () => join(mkdtempSync(join(tmpdir(), 'mini-task-cli-')), 'tasks.json');

test('the CLI adds, lists and completes tasks across restarts', () => {
  const path = dataPath();
  assert.match(runCli(['add', 'Buy milk', 'high'], path), /Buy milk/);
  const listed = runCli(['list'], path);
  assert.match(listed, /Buy milk/);
  assert.match(listed, /open/);
  assert.match(runCli(['done', '1'], path), /done/);
  assert.match(runCli(['list', 'done'], path), /Buy milk/);
  assert.doesNotMatch(runCli(['list', 'open'], path), /Buy milk/);
});

test('invalid CLI input fails with a clear message', () => {
  const path = dataPath();
  assert.throws(() => runCli(['add'], path), /USAGE/);
  assert.throws(() => runCli(['add', 'x', 'urgent'], path), /PRIORITY/);
  assert.throws(() => runCli(['frobnicate'], path), /USAGE/);
  assert.throws(() => runCli(['done', '99'], path), /TASK_NOT_FOUND/);
});
`;
export const MINI_TASK_PACKAGE = `{
  "name": "mini-task-cli",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests"
  }
}
`;
export const MINI_TASK_README = `# mini-task-cli

A tiny task manager with local JSON persistence.

\`\`\`
node --test tests
\`\`\`

The public surface is \`src/model.ts\`, \`src/store.ts\`, \`src/commands.ts\` and \`src/cli.ts\`.
`;

export const PHASE4C3A_REQUIREMENTS = [
  'R1 Add a task with a title and a priority.',
  'R2 List the stored tasks.',
  'R3 Filter the task list by status.',
  'R4 Complete a task by id.',
  'R5 Persist tasks in a local JSON file so data survives CLI restarts.',
  'R6 Reject invalid input with a clear failure message.',
  'R7 Never silently overwrite corrupt task data.',
  'R8 Existing behaviour must not regress.',
] as const;
const requirementText = (id: string): string => PHASE4C3A_REQUIREMENTS.find(requirement => requirement.startsWith(`${id} `))!;

/** The Planner step's proposal. It is validated by the deterministic granularity
 * policy before the Host approves the PlanVersion. */
export const PHASE4C3A_PROPOSAL = {
  goal: 'Deliver a small task manager CLI with durable JSON storage',
  requirements: [...PHASE4C3A_REQUIREMENTS],
  tasks: [
    {
      key: 'core', title: 'Implement createTask, parsePriority, parseStatus in src/model.ts and loadTasks, saveTasks in src/store.ts so the protected tests/store.test.ts passes. Read tests/store.test.ts first. Edit only src/model.ts and src/store.ts. You cannot run shell commands, so implement the contract from the test file. Everything you need is inside your working directory; do not explore the host directories.',
      userValue: 'Tasks keep their identity, priority and status across restarts without ever losing user data',
      deliverables: ['task-model', 'json-store'],
      scopePaths: ['src/model.ts', 'src/store.ts'],
      requirementIds: [requirementText('R5'), requirementText('R7')],
      dependencies: [],
      acceptanceCriteria: ['protected store suite passes', 'a corrupt file is reported and left untouched'],
      integrationImpact: 'Owns src/model.ts and src/store.ts; every later Task imports them read-only',
      expectedOutputs: ['src/model.ts', 'src/store.ts'],
      requiredChecks: ['pinned-test-v1-' + sha256(MINI_TASK_TEST_STORE)],
      reviewerRequired: true,
    },
    {
      key: 'cli', title: 'Implement addTask, listTasks, completeTask in src/commands.ts and runCli in src/cli.ts so the protected tests/commands.test.ts and tests/cli.test.ts pass. Read those test files first. Edit only src/commands.ts and src/cli.ts. You cannot run shell commands, so implement the contract from the test files. Everything you need is inside your working directory; do not explore the host directories.',
      userValue: 'A user can add, list, filter and complete tasks from the command line',
      deliverables: ['task-commands', 'cli-entry'],
      scopePaths: ['src/commands.ts', 'src/cli.ts'],
      requirementIds: ['R1', 'R2', 'R3', 'R4', 'R6', 'R8'].map(requirementText),
      dependencies: ['core'],
      acceptanceCriteria: ['protected command suite passes', 'protected CLI suite passes'],
      integrationImpact: 'Consumes the approved core module and owns the remaining two source files',
      expectedOutputs: ['src/commands.ts', 'src/cli.ts'],
      requiredChecks: ['pinned-test-v1-' + sha256(MINI_TASK_TEST_COMMANDS), 'pinned-test-v1-' + sha256(MINI_TASK_TEST_CLI)],
      reviewerRequired: true,
    },
  ],
} as const;

export interface Phase4C3ASetup {
  readonly directory: string; readonly dbPath: string; readonly workspaceRoot: string; readonly evidenceRoot: string;
  readonly repoRoot: string; readonly worktreesRoot: string; readonly integrationRoot: string; readonly integrationBranch: string; readonly dshHome: string;
  readonly projectId: string; readonly planId: string; readonly version: PlanVersion;
  readonly taskIds: Readonly<Record<'core' | 'cli', string>>; readonly taskKeys: readonly string[];
  readonly profileId: string; readonly roles: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>; readonly budgets: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>;
  readonly baseCommit: string; readonly granularity: ReturnType<typeof reviewPlanGranularity>;
  readonly contract: Record<string, unknown>; readonly coverage: Record<string, unknown>; readonly policy: Record<string, unknown>;
  readonly integration: { root: string; branch: string; check: { executable: string; args: string[]; timeoutMs: number } };
  readonly worktrees: { repositoryRoot: string; root: string; baseCommit: string; expectedPathsByTask: Record<string, string[]> };
  close(): void;
}

export async function setupPhase4C3A(): Promise<Phase4C3ASetup> {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-4c3a-')), dbPath = join(directory, 'core.db'), workspaceRoot = join(directory, 'workspace'), evidenceRoot = join(directory, 'evidence');
  mkdirSync(workspaceRoot); mkdirSync(evidenceRoot);
  const db = openDatabase(dbPath, 20000); migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime), kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot)), budget = new BudgetService(kernel, evidence);
  const project = core.createProject({ name: 'mini-task-cli', repositoryPath: join(directory, 'mini-task-cli') }, 'phase4c3a-project');
  const plan = core.createPlan(project.id, 'Phase 4C-3A delivery plan', 'phase4c3a-plan');

  // The Planner proposal is reviewed before approval; a mechanical split would stop here.
  const granularity = reviewPlanGranularity(JSON.parse(JSON.stringify(PHASE4C3A_PROPOSAL)));
  if (!granularity.ok) throw new Error(`PHASE4C3A_GRANULARITY: ${granularity.violations.join('; ')}`);
  writeFileSync(join(directory, 'plan-proposal.json'), JSON.stringify({ proposal: PHASE4C3A_PROPOSAL, granularity }, null, 2));

  const storeCheck = PHASE4C3A_PROPOSAL.tasks[0]!.requiredChecks[0], commandsCheck = PHASE4C3A_PROPOSAL.tasks[1]!.requiredChecks[0], cliCheck = PHASE4C3A_PROPOSAL.tasks[1]!.requiredChecks[1];
  const contract = {
    projectId: project.id, version: 1, originalGoalReference: 'phase4c3a-mini-task-cli', goalStatement: 'Deliver a task manager CLI with durable storage through the formal AgentFlow host',
    inScope: ['src/model.ts', 'src/store.ts', 'src/commands.ts', 'src/cli.ts'], outOfScope: ['tests', 'package.json', 'README.md'],
    requiredDeliverables: ['mini-task-cli'], milestoneRequirements: ['CORE_MODEL', 'CLI_FEATURES', 'INTEGRATION'],
    integrationRequirements: ['INTEGRATION_MERGE'], finalAcceptanceCriteria: ['RUN_TESTS'],
    requiredToolCapabilities: [], workflowPolicyReference: 'phase4c3a-workflow', workspacePolicyReference: 'phase4c3a-workspace',
    budgetPolicyReference: 'phase4c3a-monitor-only', securityPolicyReference: 'phase4c3a-security',
    humanFinalApprovalRequired: true, supersedesReference: null,
  };
  const coverage = {
    projectId: project.id,
    criteria: [
      {
        criterion: 'RUN_TESTS', taskKeys: ['core', 'cli'],
        artifacts: [{ taskKey: 'core', snapshotPath: 'src/model.ts' }, { taskKey: 'core', snapshotPath: 'src/store.ts' }, { taskKey: 'cli', snapshotPath: 'src/commands.ts' }, { taskKey: 'cli', snapshotPath: 'src/cli.ts' }],
        checks: [{ taskKey: 'core', checkId: storeCheck }, { taskKey: 'cli', checkId: commandsCheck }, { taskKey: 'cli', checkId: cliCheck }],
      },
      {
        criterion: 'INTEGRATION_MERGE', taskKeys: ['core', 'cli'],
        artifacts: [{ taskKey: 'core', snapshotPath: 'src/model.ts' }, { taskKey: 'core', snapshotPath: 'src/store.ts' }, { taskKey: 'cli', snapshotPath: 'src/commands.ts' }, { taskKey: 'cli', snapshotPath: 'src/cli.ts' }],
        checks: [{ taskKey: 'core', checkId: storeCheck }, { taskKey: 'cli', checkId: commandsCheck }, { taskKey: 'cli', checkId: cliCheck }],
      },
    ],
  };
  const policy = {
    projectId: project.id,
    integrationChecks: [{ id: 'integration-evidence-v1', criterion: 'INTEGRATION_MERGE' }, { id: 'project-suite-v1', criterion: 'RUN_TESTS' }],
    deliverables: [{ name: 'mini-task-cli', paths: ['src/model.ts', 'src/store.ts', 'src/commands.ts', 'src/cli.ts'] }],
    milestones: [
      { key: 'CORE_MODEL', taskKeys: ['core'], criteria: [{ criterion: 'task model and store delivered', coverageCriteria: ['RUN_TESTS'] }] },
      { key: 'CLI_FEATURES', taskKeys: ['cli'], criteria: [{ criterion: 'task commands delivered', coverageCriteria: ['RUN_TESTS'] }] },
      { key: 'INTEGRATION', taskKeys: ['core', 'cli'], criteria: [{ criterion: 'protected suite passes', coverageCriteria: ['RUN_TESTS', 'INTEGRATION_MERGE'] }] },
    ],
  };
  const contractSnap = {
    expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION', 'AGENT_CANCEL'] as string[], requiredOperationTypes: ['AGENT_DISPATCH'],
    minimumSuccessfulOperations: { AGENT_DISPATCH: 1, MODEL_INVOCATION: 1 }, maximumOperationCount: 120,
    requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: 2,
    completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
    inputManifest: [{ id: 'approved-input-core', contentHash: sha256(MINI_TASK_MODEL_SOURCE) }, { id: 'approved-input-cli', contentHash: sha256(MINI_TASK_COMMANDS_SOURCE) }],
  };
  const task = (key: string) => {
    const proposal = PHASE4C3A_PROPOSAL.tasks.find(item => item.key === key)!;
    return {
      key, title: proposal.title, requirementIds: [...proposal.requirementIds],
      expectedOutputs: [...proposal.expectedOutputs], requiredChecks: [...proposal.requiredChecks], reviewerRequired: true,
      executionContract: contractSnap,
    };
  };
  const snapshot = {
    requirements: [
      ...PHASE4C3A_REQUIREMENTS,
      'delivery-contract-sha256:' + runtime.hash(contract),
      'delivery-coverage-sha256:' + runtime.hash(coverage),
      'delivery-formal-policy-sha256:' + runtime.hash(policy),
    ],
    tasks: [task('core'), task('cli')],
    dependencies: [{ predecessor: 'core', successor: 'cli', kind: 'task_completed' as const }],
    milestones: [
      { key: 'CORE_MODEL', title: 'Task model and store', criteria: ['task model and store delivered'], taskKeys: ['core'] },
      { key: 'CLI_FEATURES', title: 'Task commands', criteria: ['task commands delivered'], taskKeys: ['cli'] },
      { key: 'INTEGRATION', title: 'Integrated delivery', criteria: ['protected suite passes'], taskKeys: ['core', 'cli'] },
    ],
  };
  const version = core.createVersion(plan.id, null, snapshot as never, 'phase4c3a-version');
  core.approveVersion(version.id, version.rowVersion, version.contentHash, 'owner', 'phase4c3a-approval');
  core.activateVersion(version.id, null, 'phase4c3a-activate');
  core.refreshReadiness(version.id, 'phase4c3a-ready');
  const tasks = core.tasks(version.id);

  // The only baseline is a fresh temporary repository with protected tests.
  const repoRoot = join(directory, 'mini-task-cli');
  mkdirSync(join(repoRoot, 'src'), { recursive: true }); mkdirSync(join(repoRoot, 'tests'));
  writeFileSync(join(repoRoot, 'src', 'model.ts'), MINI_TASK_MODEL_SOURCE);
  writeFileSync(join(repoRoot, 'src', 'store.ts'), MINI_TASK_STORE_SOURCE);
  writeFileSync(join(repoRoot, 'src', 'commands.ts'), MINI_TASK_COMMANDS_SOURCE);
  writeFileSync(join(repoRoot, 'src', 'cli.ts'), MINI_TASK_CLI_SOURCE);
  writeFileSync(join(repoRoot, 'tests', 'store.test.ts'), MINI_TASK_TEST_STORE);
  writeFileSync(join(repoRoot, 'tests', 'commands.test.ts'), MINI_TASK_TEST_COMMANDS);
  writeFileSync(join(repoRoot, 'tests', 'cli.test.ts'), MINI_TASK_TEST_CLI);
  writeFileSync(join(repoRoot, 'package.json'), MINI_TASK_PACKAGE);
  writeFileSync(join(repoRoot, 'README.md'), MINI_TASK_README);
  const git = (args: readonly string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.eol', 'lf']);
  git(['add', '-A']);
  git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'initial mini-task-cli with protected acceptance tests']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const worktreesRoot = join(directory, 'worktrees'); mkdirSync(worktreesRoot);
  const integrationRoot = join(directory, 'integration'), integrationBranch = 'agentflow-integration/main';
  git(['worktree', 'add', '-b', integrationBranch, integrationRoot, baseCommit]);
  const dshHome = join(directory, 'dsh-home'); mkdirSync(dshHome);

  const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
  await registry.registerAdapter(new SetupDeclarationAdapter());
  const aliases = ['closure', 'wt-core', 'wt-cli'];
  const profile = registry.registerProfile({
    agentId: 'builder', agentName: 'ModelScope Qwen Builder', adapterType: 'deepseek-harness', contractVersion: '1', runtimeProfile: 'autonomy',
    defaultModel: PHASE4C3A_OPAQUE_MODEL, agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission'],
    permissionScope: { projectIds: [project.id], workspaceAliases: aliases, allowPathDisclosure: true, readArtifacts: true },
    concurrencyLimit: 1, timeoutPolicy: { requestMs: 900000, cancelMs: 10000 }, enabled: true,
  }, 'phase4c3a-profile');
  const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
    const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
    const registered = registry.registerRoleContract(defaultRoleContractConfig(type, {
      project_id: project.id, role_id, permission_scope: { task_ids: tasks.map(item => item.id), workspace_aliases: aliases, read_roots: [workspaceRoot, worktreesRoot], write_roots: type === 'BUILDER' ? [worktreesRoot] : [] },
      execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
      model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: ['fake'], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
      escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 20 },
      context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
    }), `phase4c3a-role-${role_id}`);
    return [role_id, registered.id];
  })) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  budget.createPricing({
    provider: PHASE4C3A_PROVIDER, modelId: PHASE4C3A_OPAQUE_MODEL, currency: 'USD', unitsPerCurrency: 1000000,
    inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(),
    pricingVersion: 'phase4c3a-free-tier-zero-marginal', verification: 'UNVERIFIED', pricingSource: 'FREE_TIER_NO_METERED_PRICE',
  }, 'phase4c3a-price');
  // MONITOR_ONLY needs accounts without a practical ceiling and with unknown
  // costs audited rather than blocking unrelated independent work.
  const unlimited = { currency: 'USD', unitsPerCurrency: 1000000, hardLimit: Number.MAX_SAFE_INTEGER, reservationLimit: Number.MAX_SAFE_INTEGER, warningThresholdBps: 8000, unknownCostPolicy: 'HOLD_AND_CONTINUE' as const };
  const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, ...unlimited }, 'phase4c3a-project-budget');
  const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [role, budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: role, parentId: projectAccount.id, ...unlimited }, `phase4c3a-budget-${role}`).id])) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  const section = (key: 'core' | 'cli') => tasks.find(item => item.spec.key === key)!.id;
  return {
    directory, dbPath, workspaceRoot, evidenceRoot, repoRoot, worktreesRoot, integrationRoot, integrationBranch, dshHome,
    projectId: project.id, planId: plan.id, version, taskIds: { core: section('core'), cli: section('cli') }, taskKeys: ['core', 'cli'],
    profileId: profile.id, roles, budgets, baseCommit, granularity, contract, coverage, policy,
    integration: { root: integrationRoot, branch: integrationBranch, check: { executable: process.execPath, args: ['--test', 'tests/store.test.ts', 'tests/commands.test.ts', 'tests/cli.test.ts'], timeoutMs: 120000 } },
    worktrees: { repositoryRoot: repoRoot, root: worktreesRoot, baseCommit, expectedPathsByTask: { core: ['src/model.ts', 'src/store.ts'], cli: ['src/commands.ts', 'src/cli.ts'] } },
    close: () => db.close(),
  };
}
