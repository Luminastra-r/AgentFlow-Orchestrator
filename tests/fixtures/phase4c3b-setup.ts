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
import { PlanProposalService, assertPlanProposalApproved, recordPlanProposalApproval, type PlanProposalGeneration, type PlanProposalRequest } from '../../src/application/autonomy/plan-proposal.js';
import { PlanningInvocationService } from '../../src/application/autonomy/planning-invocation.js';
import { HttpModelProvider } from '../../src/infrastructure/adapters/model-provider.js';
import type { PlanVersion } from '../../src/domain/models.js';
import type { PlanProposal } from '../../src/application/autonomy/planning.js';
import { SetupDeclarationAdapter } from './phase3b3-setup.js';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
export const PHASE4C3B_PROVIDER = 'modelscope';
export const PHASE4C3B_MODEL = 'Qwen/Qwen3.8-27B';
export const PHASE4C3B_OPAQUE_MODEL = '["modelscope","Qwen/Qwen3.8-27B"]';
export const PHASE4C3B_BASE_URL = 'https://api-inference.modelscope.cn/v1';
export const PHASE4C3B_CREDENTIAL_ENV = 'MODELSCOPE_API_KEY';

/** The Phase 4C-3A baseline is already correct; the new features are stubs. */
export const MINI_TASK_MODEL_SOURCE = `export const PRIORITIES = ['low', 'normal', 'high'] as const;
export type Priority = (typeof PRIORITIES)[number];
export type Status = 'open' | 'done';

export interface Task {
  id: string;
  title: string;
  priority: Priority;
  status: Status;
  createdAt: string;
  tags?: string[];
}

export function createTask(id: string, title: string, priority: Priority, createdAt: string): Task {
  if (!title.trim()) throw new Error('TITLE_REQUIRED');
  if (!PRIORITIES.includes(priority)) throw new Error('PRIORITY_INVALID');
  return { id, title: title.trim(), priority, status: 'open', createdAt };
}

export function parsePriority(value: string | undefined): Priority {
  if (value === undefined) return 'normal';
  if (!PRIORITIES.includes(value as Priority)) throw new Error('PRIORITY_INVALID');
  return value as Priority;
}

export function parseStatus(value: string | undefined): Status | null {
  if (value === undefined) return null;
  if (value !== 'open' && value !== 'done') throw new Error('STATUS_INVALID');
  return value;
}
`;
export const MINI_TASK_STORE_SOURCE = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Task } from './model.ts';

export interface Store {
  readonly path: string;
}

export function openStore(path: string): Store {
  return { path };
}

export function loadTasks(store: Store): Task[] {
  if (!existsSync(store.path)) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(store.path, 'utf8')); }
  catch { throw new Error('CORRUPT_STORE'); }
  if (!Array.isArray(parsed)) throw new Error('CORRUPT_STORE');
  return parsed as Task[];
}

export function saveTasks(store: Store, tasks: readonly Task[]): void {
  // A corrupt file is reported, never overwritten.
  if (existsSync(store.path)) loadTasks(store);
  writeFileSync(store.path, JSON.stringify(tasks, null, 2));
}
`;
export const MINI_TASK_COMMANDS_SOURCE = `import { createTask, parsePriority, parseStatus, type Task } from './model.ts';
import { loadTasks, saveTasks, type Store } from './store.ts';

export interface AddTaskInput { id: string; title: string; priority: string; createdAt: string; tags?: string[] }
export interface ListFilter { status?: string; tag?: string }

export function addTask(store: Store, input: AddTaskInput): Task {
  const priority = parsePriority(input.priority);
  const task = createTask(input.id, input.title, priority, input.createdAt);
  if (input.tags !== undefined) throw new Error('NOT_IMPLEMENTED_TAGS');
  const tasks = loadTasks(store);
  tasks.push(task);
  saveTasks(store, tasks);
  return task;
}

export function listTasks(store: Store, filter?: ListFilter): Task[] {
  const tasks = loadTasks(store);
  if (filter?.tag !== undefined) throw new Error('NOT_IMPLEMENTED_TAG_FILTER');
  const status = parseStatus(filter?.status);
  return status ? tasks.filter(task => task.status === status) : tasks;
}

export function completeTask(store: Store, id: string): Task {
  const tasks = loadTasks(store);
  const task = tasks.find(item => item.id === id);
  if (!task) throw new Error('TASK_NOT_FOUND');
  task.status = 'done';
  saveTasks(store, tasks);
  return task;
}
`;
export const MINI_TASK_EXPORT_SOURCE = `import { loadTasks, type Store } from './store.ts';

export interface ExportResult {
  path: string;
  count: number;
}

export function exportTasks(store: Store, targetPath: string): ExportResult {
  throw new Error('NOT_IMPLEMENTED_EXPORT');
}
`;
export const MINI_TASK_CLI_SOURCE = `import { openStore, loadTasks } from './store.ts';
import { addTask, completeTask, listTasks } from './commands.ts';
import { exportTasks } from './export.ts';

/** Returns the text the CLI prints for one invocation. */
export function runCli(argv: readonly string[], dataPath: string): string {
  const [command, ...rest] = argv;
  const store = openStore(dataPath);
  if (command === 'add') {
    if (!rest[0]) throw new Error('USAGE: add <title> [priority] [tags]');
    const task = addTask(store, { id: String(loadTasks(store).length + 1), title: rest[0], priority: rest[1] ?? 'normal', createdAt: new Date().toISOString(), ...(rest[2] ? { tags: rest[2].split(',') } : {}) });
    return \`added \${task.id} \${task.title}\`;
  }
  if (command === 'list') {
    if (rest[0] === '--tag') return listTasks(store, { tag: rest[1] }).map(task => \`\${task.id} [\${task.status}] \${task.title}\`).join('\\n') || 'no tasks';
    return listTasks(store, rest[0] ? { status: rest[0] } : undefined).map(task => \`\${task.id} [\${task.status}] \${task.title}\`).join('\\n') || 'no tasks';
  }
  if (command === 'done') {
    if (!rest[0]) throw new Error('USAGE: done <id>');
    const task = completeTask(store, rest[0]);
    return \`done \${task.id} \${task.title}\`;
  }
  if (command === 'export') {
    if (!rest[0]) throw new Error('USAGE: export <path>');
    return exportTasks(store, rest[0]).path;
  }
  throw new Error('USAGE: unknown command');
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
export const MINI_TASK_TEST_TAGS = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTasks, openStore } from '../src/store.ts';
import { addTask, listTasks } from '../src/commands.ts';

const store = () => openStore(join(mkdtempSync(join(tmpdir(), 'mini-task-cli-')), 'tasks.json'));
const at = '2026-01-01T00:00:00.000Z';

test('addTask normalizes and persists tags', () => {
  const s = store();
  const task = addTask(s, { id: 't1', title: 'A', priority: 'high', createdAt: at, tags: [' Work ', 'URGENT'] });
  assert.deepEqual(task.tags, ['work', 'urgent']);
  assert.deepEqual(loadTasks(s)[0]!.tags, ['work', 'urgent']);
  assert.throws(() => addTask(s, { id: 't2', title: 'B', priority: 'low', createdAt: at, tags: ['bad tag'] }), /TAG/);
  assert.throws(() => addTask(s, { id: 't3', title: 'C', priority: 'low', createdAt: at, tags: [''] }), /TAG/);
});

test('listTasks filters by tag, case-insensitively, combined with status', () => {
  const s = store();
  addTask(s, { id: 't1', title: 'A', priority: 'low', createdAt: at, tags: ['work'] });
  addTask(s, { id: 't2', title: 'B', priority: 'low', createdAt: at, tags: ['work', 'home'] });
  addTask(s, { id: 't3', title: 'C', priority: 'low', createdAt: at, tags: ['home'] });
  assert.deepEqual(listTasks(s, { tag: 'WORK' }).map(task => task.id), ['t1', 't2']);
  assert.deepEqual(listTasks(s, { tag: 'home', status: 'open' }).map(task => task.id), ['t2', 't3']);
  assert.deepEqual(listTasks(s, { tag: 'missing' }), []);
  assert.throws(() => listTasks(s, { tag: 'bad tag' }), /TAG/);
});
`;
export const MINI_TASK_TEST_EXPORT = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store.ts';
import { addTask } from '../src/commands.ts';
import { exportTasks } from '../src/export.ts';
import { runCli } from '../src/cli.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'mini-task-cli-'));
const at = '2026-01-01T00:00:00.000Z';

test('exportTasks writes a JSON snapshot of every task', () => {
  const root = dir(), s = openStore(join(root, 'tasks.json')), target = join(root, 'export.json');
  addTask(s, { id: 't1', title: 'A', priority: 'low', createdAt: at, tags: ['work'] });
  addTask(s, { id: 't2', title: 'B', priority: 'high', createdAt: at });
  const result = exportTasks(s, target);
  assert.equal(result.count, 2);
  assert.equal(result.path, target);
  const body = JSON.parse(readFileSync(target, 'utf8')) as { count: number; tasks: { id: string; tags?: string[] }[] };
  assert.equal(body.count, 2);
  assert.deepEqual(body.tasks.map(task => task.id), ['t1', 't2']);
  assert.deepEqual(body.tasks[0]!.tags, ['work']);
});

test('export never overwrites an existing file and never reads a corrupt store', () => {
  const root = dir(), s = openStore(join(root, 'tasks.json'));
  addTask(s, { id: 't1', title: 'A', priority: 'low', createdAt: at });
  const target = join(root, 'export.json');
  writeFileSync(target, 'keep');
  assert.throws(() => exportTasks(s, target), /EXPORT_EXISTS/);
  assert.equal(readFileSync(target, 'utf8'), 'keep');
  const corruptRoot = dir(), corrupt = openStore(join(corruptRoot, 'tasks.json'));
  writeFileSync(corrupt.path, '{ not json');
  assert.throws(() => exportTasks(corrupt, join(corruptRoot, 'new.json')), /CORRUPT_STORE/);
  assert.equal(existsSync(join(corruptRoot, 'new.json')), false);
});

test('the CLI exposes export and tag filtering', () => {
  const root = dir(), path = join(root, 'tasks.json'), target = join(root, 'export.json');
  assert.match(runCli(['add', 'A', 'high', 'work'], path), /A/);
  assert.match(runCli(['add', 'B', 'low', 'home'], path), /B/);
  assert.match(runCli(['list', '--tag', 'work'], path), /A/);
  assert.doesNotMatch(runCli(['list', '--tag', 'work'], path), /B/);
  assert.match(runCli(['export', target], path), /export\\.json/);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).count, 2);
  assert.throws(() => runCli(['export'], path), /USAGE/);
});
`;
export const MINI_TASK_PACKAGE = `{
  "name": "mini-task-cli",
  "version": "1.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests"
  }
}
`;
export const MINI_TASK_README = `# mini-task-cli

A tiny task manager with local JSON persistence, tags and JSON export.

\`\`\`
node --test tests
\`\`\`

The public surface is \`src/model.ts\`, \`src/store.ts\`, \`src/commands.ts\`, \`src/cli.ts\` and \`src/export.ts\`.
`;

export const PHASE4C3B_REQUIREMENTS = [
  'R1 Add a task with a title and a priority.',
  'R2 List the stored tasks.',
  'R3 Filter the task list by status.',
  'R4 Complete a task by id.',
  'R5 Persist tasks in a local JSON file so data survives CLI restarts.',
  'R6 Reject invalid input with a clear failure message.',
  'R7 Never silently overwrite corrupt task data.',
  'R8 Existing behaviour must not regress.',
  'R9 Attach normalized tags to a task and filter the list by tag.',
  'R10 Export every task to a new JSON file with a count.',
  'R11 Export must never overwrite an existing file or read a corrupt store.',
  'R12 The CLI must expose tag filtering and export.',
] as const;

const TESTS = { store: MINI_TASK_TEST_STORE, commands: MINI_TASK_TEST_COMMANDS, cli: MINI_TASK_TEST_CLI, tags: MINI_TASK_TEST_TAGS, export: MINI_TASK_TEST_EXPORT } as const;
const TEST_PATHS = { store: 'tests/store.test.ts', commands: 'tests/commands.test.ts', cli: 'tests/cli.test.ts', tags: 'tests/tags.test.ts', export: 'tests/export.test.ts' } as const;
export const PHASE4C3B_BASELINE: Record<string, string> = {
  'src/model.ts': MINI_TASK_MODEL_SOURCE, 'src/store.ts': MINI_TASK_STORE_SOURCE, 'src/commands.ts': MINI_TASK_COMMANDS_SOURCE,
  'src/cli.ts': MINI_TASK_CLI_SOURCE, 'src/export.ts': MINI_TASK_EXPORT_SOURCE,
  'tests/store.test.ts': TESTS.store, 'tests/commands.test.ts': TESTS.commands, 'tests/cli.test.ts': TESTS.cli,
  'tests/tags.test.ts': TESTS.tags, 'tests/export.test.ts': TESTS.export,
  'package.json': MINI_TASK_PACKAGE, 'README.md': MINI_TASK_README,
};
export const PHASE4C3B_WRITABLE = ['src/model.ts', 'src/store.ts', 'src/commands.ts', 'src/cli.ts', 'src/export.ts'] as const;

export interface Phase4C3BSetupOptions { readonly generate?: (prompt: string) => Promise<PlanProposalGeneration>; readonly actor?: string }
export interface Phase4C3BSetup {
  readonly directory: string; readonly dbPath: string; readonly workspaceRoot: string; readonly evidenceRoot: string;
  readonly repoRoot: string; readonly worktreesRoot: string; readonly integrationRoot: string; readonly integrationBranch: string; readonly dshHome: string;
  readonly projectId: string; readonly planId: string; readonly version: PlanVersion;
  readonly taskKeys: readonly string[]; readonly proposal: PlanProposal; readonly proposalKey: string; readonly approval: { approvalId: string };
  readonly planning: { readonly provider: string; readonly model: string; readonly usage: PlanProposalGeneration['usage']; readonly usageSource: string; readonly revisions: number; readonly warnings: readonly string[]; readonly approvalActor: string };
  readonly planningAccounting: {
    readonly operations: readonly { id: string; provider: string; modelId: string | null; status: string; projectId: string | null; attemptId: string | null; reservationId: string | null }[];
    readonly ledger: readonly { kind: string; usageStatus: string; estimatedCost: number; actualCost: number | null; roleId: string | null; taskId: string | null; attemptId: string | null }[];
    readonly reservation: { status: string; amount: number; actualCost: number | null } | null;
    readonly evidenceTypes: readonly string[];
  };
  readonly profileId: string; readonly roles: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>; readonly budgets: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>;
  readonly baseCommit: string;
  readonly contract: Record<string, unknown>; readonly coverage: Record<string, unknown>; readonly policy: Record<string, unknown>;
  readonly integration: { root: string; branch: string; check: { executable: string; args: string[]; timeoutMs: number } };
  readonly worktrees: { repositoryRoot: string; root: string; baseCommit: string; expectedPathsByTask: Record<string, string[]> };
  close(): void;
}

/** A real Planner call is the default; tests may inject the same contract. The
 * model only proposes; the trusted approval and PlanVersion commands stay here.
 * The metered default attributes the call to the Project through the same
 * Operation/Reservation/Ledger tables as Builder work. */
export async function setupPhase4C3B(options: Phase4C3BSetupOptions = {}): Promise<Phase4C3BSetup> {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-4c3b-')), dbPath = join(directory, 'core.db'), workspaceRoot = join(directory, 'workspace'), evidenceRoot = join(directory, 'evidence');
  mkdirSync(workspaceRoot); mkdirSync(evidenceRoot);
  const db = openDatabase(dbPath, 20000); migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime), kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot)), budget = new BudgetService(kernel, evidence);
  const project = core.createProject({ name: 'mini-task-cli', repositoryPath: join(directory, 'mini-task-cli') }, 'phase4c3b-project');
  const plan = core.createPlan(project.id, 'Phase 4C-3B model-planned delivery', 'phase4c3b-plan');
  const unlimited = { currency: 'USD', unitsPerCurrency: 1000000, hardLimit: Number.MAX_SAFE_INTEGER, reservationLimit: Number.MAX_SAFE_INTEGER, warningThresholdBps: 8000, unknownCostPolicy: 'HOLD_AND_CONTINUE' as const };
  budget.createPricing({
    provider: PHASE4C3B_PROVIDER, modelId: PHASE4C3B_OPAQUE_MODEL, currency: 'USD', unitsPerCurrency: 1000000,
    inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(),
    pricingVersion: 'phase4c3b-free-tier-zero-marginal', verification: 'UNVERIFIED', pricingSource: 'FREE_TIER_NO_METERED_PRICE',
  }, 'phase4c3b-price');
  const planningPrice = budget.createPricing({
    provider: PHASE4C3B_PROVIDER, modelId: PHASE4C3B_MODEL, currency: 'USD', unitsPerCurrency: 1000000,
    inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(),
    pricingVersion: 'phase4c3b-planner-free-tier-zero-marginal', verification: 'UNVERIFIED', pricingSource: 'FREE_TIER_NO_METERED_PRICE',
  }, 'phase4c3b-planner-price');
  const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, ...unlimited }, 'phase4c3b-project-budget');
  const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [role, budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: role, parentId: projectAccount.id, ...unlimited }, `phase4c3b-budget-${role}`).id])) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;

  const request: PlanProposalRequest = {
    projectId: project.id, goal: 'Add tags with tag filtering and JSON export to the existing task manager CLI without regressing any existing behaviour.',
    requirements: [...PHASE4C3B_REQUIREMENTS], writablePaths: [...PHASE4C3B_WRITABLE],
    checks: [
      { checkId: 'pinned-test-v1-' + sha256(TESTS.store), testPath: TEST_PATHS.store, requirements: [PHASE4C3B_REQUIREMENTS[4], PHASE4C3B_REQUIREMENTS[6], PHASE4C3B_REQUIREMENTS[7]], description: 'model and store regression suite' },
      { checkId: 'pinned-test-v1-' + sha256(TESTS.commands), testPath: TEST_PATHS.commands, requirements: [PHASE4C3B_REQUIREMENTS[0], PHASE4C3B_REQUIREMENTS[1], PHASE4C3B_REQUIREMENTS[2], PHASE4C3B_REQUIREMENTS[3], PHASE4C3B_REQUIREMENTS[7]], description: 'command regression suite' },
      { checkId: 'pinned-test-v1-' + sha256(TESTS.cli), testPath: TEST_PATHS.cli, requirements: [PHASE4C3B_REQUIREMENTS[0], PHASE4C3B_REQUIREMENTS[1], PHASE4C3B_REQUIREMENTS[3], PHASE4C3B_REQUIREMENTS[5], PHASE4C3B_REQUIREMENTS[7]], description: 'CLI regression suite' },
      { checkId: 'pinned-test-v1-' + sha256(TESTS.tags), testPath: TEST_PATHS.tags, requirements: [PHASE4C3B_REQUIREMENTS[8]], description: 'tag normalization and filtering suite' },
      { checkId: 'pinned-test-v1-' + sha256(TESTS.export), testPath: TEST_PATHS.export, requirements: [PHASE4C3B_REQUIREMENTS[9], PHASE4C3B_REQUIREMENTS[10], PHASE4C3B_REQUIREMENTS[11]], description: 'export safety and CLI suite' },
    ],
    sourceFiles: PHASE4C3B_WRITABLE.map(path => ({ path, content: PHASE4C3B_BASELINE[path]! })),
    testFiles: Object.values(TEST_PATHS).map(path => ({ path, content: PHASE4C3B_BASELINE[path]! })),
    policy: { minTasks: 1, maxTasks: 8, rejectOverlappingDeliverables: true, maxExpectedOutputsPerTask: 4 }, maxRevisions: 1,
  };
  const meteredPlanner = options.generate ? null : new PlanningInvocationService({
    kernel, evidence, budget,
    provider: new HttpModelProvider({
      id: 'modelscope-planner', kind: 'compatible', protocol: 'chat-completions', base_url: PHASE4C3B_BASE_URL, secret_ref: PHASE4C3B_CREDENTIAL_ENV,
      capabilities: { streaming: true, streaming_usage: true, json_object: false, reasoning: false }, allow_loopback_http: false,
    }, reference => process.env[reference]),
    providerId: PHASE4C3B_PROVIDER, modelId: PHASE4C3B_MODEL, requestedModel: PHASE4C3B_MODEL, projectId: project.id,
    pricingSnapshotId: planningPrice.id, executionRoleId: 'planner', maxOutputTokens: 2048, estimatedInputTokens: 20000, timeoutMs: 900000,
  });
  const service = new PlanProposalService({
    kernel, generate: options.generate ?? (prompt => {
      if (!process.env[PHASE4C3B_CREDENTIAL_ENV]) throw new Error(`MODELSCOPE_KEY_MISSING: set ${PHASE4C3B_CREDENTIAL_ENV} for a real Planner run`);
      return meteredPlanner!.generate(prompt, `auto/plan-proposal/${project.id}`);
    }),
  });
  const proposalKey = `auto/plan-proposal/${project.id}`, approvalKey = `auto/plan-approval/${project.id}`;
  const record = await service.propose(request, proposalKey);
  const approval = recordPlanProposalApproval({ kernel }, { proposalKey, actor: options.actor ?? 'phase4c3b-test-operator', note: 'Explicit trusted approval of the model proposal for this controlled run' }, approvalKey);
  const approved = assertPlanProposalApproved({ kernel }, proposalKey, approvalKey);
  // Project-level planning attribution is read back from the same tables Builder
  // work uses. No Task, Attempt or second ledger is created for the Planner.
  const planningOperations = kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.projectId === project.id && operation.attemptId === undefined));
  const planningOperationIds = new Set(planningOperations.map(operation => operation.id));
  const planningLedger = budget.ledger().filter(entry => planningOperationIds.has(entry.operationId));
  const planningReservation = planningOperations.flatMap(operation => operation.reservationId ? [kernel.store.atomic(tx => tx.get('budget_reservations', operation.reservationId!))] : []).at(0) ?? null;
  const planningEvidenceTypes = kernel.store.atomic(tx => tx.list('evidence_records').filter(entry => entry.operationId !== null && planningOperationIds.has(entry.operationId)).map(entry => entry.evidenceType));
  const planningAccounting = {
    operations: planningOperations.map(operation => ({ id: operation.id, provider: operation.provider, modelId: operation.modelId, status: operation.status, projectId: operation.projectId ?? null, attemptId: operation.attemptId ?? null, reservationId: operation.reservationId })),
    ledger: planningLedger.map(entry => ({ kind: entry.kind, usageStatus: entry.usageStatus, estimatedCost: entry.estimatedCost, actualCost: entry.actualCost, roleId: entry.roleId ?? null, taskId: entry.taskId ?? null, attemptId: entry.attemptId ?? null })),
    reservation: planningReservation ? { status: planningReservation.status, amount: planningReservation.amount, actualCost: planningReservation.actualCost } : null,
    evidenceTypes: [...new Set(planningEvidenceTypes)],
  };

  const taskProposal = (key: string) => record.proposal.tasks.find(task => task.key === key)!;
  void taskProposal;
  const milestoneKey = (key: string): string => key.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const allOutputs = [...new Set(record.proposal.tasks.flatMap(task => task.expectedOutputs))];
  const contract = {
    projectId: project.id, version: 1, originalGoalReference: 'phase4c3b-mini-task-cli-tags-export', goalStatement: record.proposal.goal,
    inScope: [...PHASE4C3B_WRITABLE], outOfScope: ['tests', 'package.json', 'README.md'],
    requiredDeliverables: ['mini-task-cli'], milestoneRequirements: [...record.proposal.tasks.map(task => milestoneKey(task.key)), 'INTEGRATION'],
    integrationRequirements: ['INTEGRATION_MERGE'], finalAcceptanceCriteria: ['RUN_TESTS'],
    requiredToolCapabilities: [], workflowPolicyReference: 'phase4c3b-workflow', workspacePolicyReference: 'phase4c3b-workspace',
    budgetPolicyReference: 'phase4c3b-monitor-only', securityPolicyReference: 'phase4c3b-security',
    humanFinalApprovalRequired: true, supersedesReference: null,
  };
  const coverage = {
    projectId: project.id,
    criteria: (['RUN_TESTS', 'INTEGRATION_MERGE'] as const).map(criterion => ({
      criterion,
      taskKeys: record.proposal.tasks.map(task => task.key),
      artifacts: record.proposal.tasks.flatMap(task => task.expectedOutputs.map(snapshotPath => ({ taskKey: task.key, snapshotPath }))),
      checks: record.proposal.tasks.flatMap(task => task.requiredChecks.map(checkId => ({ taskKey: task.key, checkId }))),
    })),
  };
  const policy = {
    projectId: project.id,
    integrationChecks: [{ id: 'integration-evidence-v1', criterion: 'INTEGRATION_MERGE' }, { id: 'project-suite-v1', criterion: 'RUN_TESTS' }],
    deliverables: [{ name: 'mini-task-cli', paths: allOutputs }],
    milestones: [
      ...record.proposal.tasks.map(task => ({ key: milestoneKey(task.key), taskKeys: [task.key], criteria: [{ criterion: `${task.key} delivered`, coverageCriteria: ['RUN_TESTS'] }] })),
      { key: 'INTEGRATION', taskKeys: record.proposal.tasks.map(task => task.key), criteria: [{ criterion: 'protected suites pass', coverageCriteria: ['RUN_TESTS', 'INTEGRATION_MERGE'] }] },
    ],
  };
  const contractSnap = {
    expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION', 'AGENT_CANCEL'] as string[], requiredOperationTypes: ['AGENT_DISPATCH'],
    minimumSuccessfulOperations: { AGENT_DISPATCH: 1, MODEL_INVOCATION: 1 }, maximumOperationCount: 160,
    requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: allOutputs.length,
    completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
    inputManifest: [{ id: 'approved-baseline', contentHash: sha256(PHASE4C3B_BASELINE['src/model.ts']!) }],
  };
  // The collector maps one approved input entry to each expected output, so the
  // Task contract carries exactly as many entries as it writes files.
  const taskContract = (task: PlanProposal['tasks'][number]) => ({
    ...contractSnap, expectedOutputCount: task.expectedOutputs.length,
    inputManifest: task.expectedOutputs.map((path, index) => ({ id: `baseline-${index}`, contentHash: sha256(PHASE4C3B_BASELINE[path] ?? '') })),
  });
  const snapshot = {
    requirements: [...approved.proposal.requirements, 'delivery-contract-sha256:' + runtime.hash(contract), 'delivery-coverage-sha256:' + runtime.hash(coverage), 'delivery-formal-policy-sha256:' + runtime.hash(policy)],
    tasks: record.proposal.tasks.map(task => ({
      key: task.key, title: task.title, requirementIds: [...task.requirementIds], expectedOutputs: [...task.expectedOutputs],
      requiredChecks: [...task.requiredChecks], reviewerRequired: task.reviewerRequired,
      executionContract: taskContract(task),
    })),
    dependencies: record.proposal.tasks.flatMap(task => task.dependencies.map(predecessor => ({ predecessor, successor: task.key, kind: 'task_completed' as const }))),
    milestones: [
      ...record.proposal.tasks.map(task => ({ key: milestoneKey(task.key), title: task.title, criteria: [`${task.key} delivered`], taskKeys: [task.key] })),
      { key: 'INTEGRATION', title: 'Integrated delivery', criteria: ['protected suites pass'], taskKeys: record.proposal.tasks.map(task => task.key) },
    ],
  };
  const version = core.createVersion(plan.id, null, snapshot as never, 'phase4c3b-version');
  core.approveVersion(version.id, version.rowVersion, version.contentHash, `human:${approval.approvalId}`, 'phase4c3b-approval');
  core.activateVersion(version.id, null, 'phase4c3b-activate');
  core.refreshReadiness(version.id, 'phase4c3b-ready');
  const tasks = core.tasks(version.id);

  const repoRoot = join(directory, 'mini-task-cli');
  mkdirSync(join(repoRoot, 'src'), { recursive: true }); mkdirSync(join(repoRoot, 'tests'));
  for (const [path, content] of Object.entries(PHASE4C3B_BASELINE)) writeFileSync(join(repoRoot, path), content);
  const git = (args: readonly string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.eol', 'lf']);
  git(['add', '-A']);
  git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'initial mini-task-cli baseline with protected acceptance tests']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const worktreesRoot = join(directory, 'worktrees'); mkdirSync(worktreesRoot);
  const integrationRoot = join(directory, 'integration'), integrationBranch = 'agentflow-integration/main';
  git(['worktree', 'add', '-b', integrationBranch, integrationRoot, baseCommit]);
  const dshHome = join(directory, 'dsh-home'); mkdirSync(dshHome);

  const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
  await registry.registerAdapter(new SetupDeclarationAdapter());
  const aliases = ['closure', ...record.proposal.tasks.map(task => `wt-${task.key}`)];
  const profile = registry.registerProfile({
    agentId: 'builder', agentName: 'ModelScope Qwen Builder', adapterType: 'deepseek-harness', contractVersion: '1', runtimeProfile: 'autonomy',
    defaultModel: PHASE4C3B_OPAQUE_MODEL, agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission'],
    permissionScope: { projectIds: [project.id], workspaceAliases: aliases, allowPathDisclosure: true, readArtifacts: true },
    concurrencyLimit: 2, timeoutPolicy: { requestMs: 900000, cancelMs: 10000 }, enabled: true,
  }, 'phase4c3b-profile');
  const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
    const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
    const registered = registry.registerRoleContract(defaultRoleContractConfig(type, {
      project_id: project.id, role_id, permission_scope: { task_ids: tasks.map(item => item.id), workspace_aliases: aliases, read_roots: [workspaceRoot, worktreesRoot], write_roots: type === 'BUILDER' ? [worktreesRoot] : [] },
      execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
      model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: ['fake'], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
      escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 20 },
      context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
    }), `phase4c3b-role-${role_id}`);
    return [role_id, registered.id];
  })) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  const expectedPathsByTask = Object.fromEntries(record.proposal.tasks.map(task => [task.key, [...task.expectedOutputs]]));
  const testArgs = ['--test', ...Object.values(TEST_PATHS).filter(path => PHASE4C3B_BASELINE[path] !== undefined)];
  return {
    directory, dbPath, workspaceRoot, evidenceRoot, repoRoot, worktreesRoot, integrationRoot, integrationBranch, dshHome,
    projectId: project.id, planId: plan.id, version: core.getVersion(version.id), taskKeys: record.proposal.tasks.map(task => task.key), proposal: record.proposal, proposalKey,
    approval: { approvalId: approval.approvalId }, profileId: profile.id, roles, budgets, baseCommit, contract, coverage, policy,
    planning: { provider: record.model.provider, model: record.model.model, usage: record.model.usage, usageSource: record.model.usageSource, revisions: record.revisions, warnings: record.review.warnings, approvalActor: `human:${approval.approvalId}` },
    planningAccounting,
    integration: { root: integrationRoot, branch: integrationBranch, check: { executable: process.execPath, args: testArgs, timeoutMs: 180000 } },
    worktrees: { repositoryRoot: repoRoot, root: worktreesRoot, baseCommit, expectedPathsByTask },
    close: () => db.close(),
  };
}
