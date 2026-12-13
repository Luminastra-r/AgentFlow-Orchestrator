import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteUnitOfWork } from '../../infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../../infrastructure/persistence/sqlite/execution-store.js';
import { SqliteAgentStore } from '../../infrastructure/persistence/sqlite/agent-store.js';
import { LocalEvidenceFiles } from '../../infrastructure/evidence/local-files.js';
import { HttpModelProvider } from '../../infrastructure/adapters/model-provider.js';
import { runtime as defaultRuntime } from '../../infrastructure/runtime.js';
import { Core } from '../core.js';
import { ExecutionKernel } from '../execution/kernel.js';
import { EvidenceService } from '../execution/evidence.js';
import { BudgetService } from '../execution/budget.js';
import { AgentRegistry } from '../agents/registry.js';
import { ProfileDeclarationAdapter } from '../agents/declaration-adapter.js';
import { defaultRoleContractConfig } from '../roles/role-service.js';
import { PlanProposalService, type PlanProposalGeneration, type PlanProposalRequest } from '../autonomy/plan-proposal.js';
import { PlanningInvocationService } from '../autonomy/planning-invocation.js';
import type { PlanProposal } from '../autonomy/planning.js';
import { ModelSpecSchema, profileIdFor, type ModelSpec } from '../../host/config.js';
import { ensure } from '../../domain/errors.js';
import { isPinnableTestPath, pinnedTestHash } from '../autonomy/checks.js';
import type { Runtime } from '../../ports/unit-of-work.js';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** Directories that never belong in a Planner excerpt. */
const SOURCE_SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.agentflow']);
const SOURCE_FILE_LIMIT = 24;
const SOURCE_EXCERPT_LIMIT = 3900;

/** Expands `sourcePaths` into deterministic, readable text files.
 *
 * A configured path may be a file or a directory: `agentflow init` writes `src`,
 * and reading that as a file used to fail with EISDIR before the Planner ever
 * ran. Directories are walked in code-unit name order so repeated `plan` calls
 * show the Planner the same repository bytes. */
export function listSourceFiles(
  repositoryPath: string,
  paths: readonly string[],
  fileLimit = SOURCE_FILE_LIMIT,
): { path: string; content: string }[] {
  const selected: string[] = [];
  const walk = (relative: string): void => {
    const entries = readdirSync(join(repositoryPath, relative), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (selected.length >= fileLimit) return;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SOURCE_SKIP.has(entry.name)) walk(child);
      } else if (entry.isFile()) selected.push(child);
    }
  };
  for (const declared of paths) {
    if (selected.length >= fileLimit) break;
    const normalized = declared.replace(/\\/g, '/').replace(/^\.\//, '');
    const stat = statSync(join(repositoryPath, normalized), { throwIfNoEntry: false });
    ensure(stat !== undefined, 'SOURCE_PATH_MISSING', `Configured source path does not exist: ${declared}`);
    if (stat.isDirectory()) walk(normalized);
    else {
      ensure(stat.isFile(), 'SOURCE_PATH_TYPE', `Configured source path is not a regular file or directory: ${declared}`);
      selected.push(normalized);
    }
  }
  const seen = new Set<string>();
  return selected
    .filter(path => {
      const key = path.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(path => ({ path, content: readFileSync(join(repositoryPath, path), 'utf8').slice(0, SOURCE_EXCERPT_LIMIT) }))
    .filter(file => !file.content.includes('\u0000') && file.content.trim().length > 0);
}

/**
 * Everything the user must state once, in `agentflow.config.json`.
 * The bootstrap derives project/plan/roles/budgets/worktrees from it; the user is
 * never asked to hand-write those.
 */
export const BootstrapInputSchema = z.strictObject({
  projectName: z.string().min(1),
  /** Git repository the Builder will work in. Must already exist. */
  repositoryPath: z.string().min(1),
  goal: z.string().trim().min(1),
  requirements: z.array(z.string().min(1)).min(1).max(64),
  /** Repository-relative files the Builder may modify. */
  writablePaths: z.array(z.string().min(1)).min(1).max(64),
  /** Repository-relative files the Planner is shown (excerpted). */
  sourcePaths: z.array(z.string().min(1)).min(1).max(64),
  /** Pinned acceptance tests. Their bytes are the contract. */
  checks: z.array(z.strictObject({
    testPath: z.string().min(1),
    requirements: z.array(z.string().min(1)).min(1),
    description: z.string().min(1),
  })).min(1).max(16),
  milestoneTitles: z.array(z.string().min(1)).min(2).max(8),
  models: z.strictObject({
    planner: ModelSpecSchema,
    reviewer: ModelSpecSchema.optional(),
    builder: ModelSpecSchema,
  }),
  policy: z.strictObject({ minTasks: z.number().int().min(2).max(8), maxTasks: z.number().int().min(2).max(12) }).default({ minTasks: 2, maxTasks: 3 }),
  maxRevisions: z.number().int().min(0).max(3).default(2),
});
export type BootstrapInput = z.infer<typeof BootstrapInputSchema>;

export interface BootstrapResult {
  readonly projectId: string;
  readonly planId: string;
  readonly planVersionId: string;
  readonly planHash: string;
  readonly repositoryPath: string;
  readonly baseCommit: string;
  readonly worktreesRoot: string;
  readonly integrationRoot: string;
  readonly integrationBranch: string;
  readonly roles: Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  readonly budgets: Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  readonly taskKeys: readonly string[];
  readonly milestones: readonly { key: string; taskKeys: readonly string[] }[];
  readonly proposal: PlanProposal;
  readonly planning: { provider: string; model: string; revisions: number; usageSource: string };
  /** Formal artefacts derived from the approved plan; `run` needs them verbatim. */
  readonly formal: { contract: Record<string, unknown>; coverage: Record<string, unknown>; policy: Record<string, unknown> };
  readonly expectedPathsByTask: Record<string, string[]>;
}

export interface BootstrapDeps {
  readonly evidenceRoot: string;
  readonly worktreesRoot: string;
  readonly integrationRoot: string;
  readonly runtime?: Runtime;
  /** Output budget for one Planner request. A reasoning model spends part of it on
   * hidden reasoning before it emits the plan, so a small budget returns a billed
   * response with no content at all. */
  readonly plannerMaxOutputTokens?: number;
  /** Supply a reviewed goal proposal or an injected test provider. */
  readonly generateOverride?: (prompt: string) => Promise<PlanProposalGeneration>;
}

function git(repositoryPath: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repositoryPath, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, windowsHide: true }).trim();
}

/** Reads the single test file each check pins. A check id is the sha256 of one file's
 * bytes, so `testPath` must name a file that exists inside the repository. A directory
 * or a typo has to be reported as a configuration error: as a raw EISDIR/ENOENT from
 * readFileSync it crashed `plan` before the first Planner call and said nothing about
 * which config value was wrong. */
export function loadPinnedChecks(
  repositoryPath: string,
  checks: readonly { readonly testPath: string; readonly requirements: string[]; readonly description: string }[],
): { checkId: string; testPath: string; content: string; requirements: string[]; description: string }[] {
  return checks.map(check => {
    const absolute = join(repositoryPath, check.testPath);
    ensure(existsSync(absolute), 'CHECK_TEST_PATH_MISSING', `checks[].testPath must name an existing test file inside the repository (got ${JSON.stringify(check.testPath)})`);
    ensure(!statSync(absolute).isDirectory(), 'CHECK_TEST_PATH_DIRECTORY', `checks[].testPath must name a test file, not a directory (got ${JSON.stringify(check.testPath)}): each check is pinned by the sha256 of exactly one file`);
    ensure(isPinnableTestPath(check.testPath), 'CHECK_TEST_PATH_NOT_PINNABLE', `checks[].testPath must be a *.test.* or *.spec.* file under test/ or tests/ (got ${JSON.stringify(check.testPath)}): the pinned-check executor only searches those roots, so any other path could never pass`);
    const content = readFileSync(absolute, 'utf8');
    return { checkId: `pinned-test-v1-${pinnedTestHash(Buffer.from(content, 'utf8'))}`, testPath: check.testPath, content, requirements: check.requirements, description: check.description };
  });
}

/** Open a metered planning session before an empty workspace has a Git baseline. */
export function planningSession(db: DatabaseSync, input: Pick<BootstrapInput, 'projectName' | 'repositoryPath' | 'models'>, deps: BootstrapDeps, keyPrefix = 'agentflow') {
  const runtime = deps.runtime ?? defaultRuntime;
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
  const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(deps.evidenceRoot));
  const budget = new BudgetService(kernel, evidence);

  const project = core.createProject({ name: input.projectName, repositoryPath: input.repositoryPath }, `${keyPrefix}-project`);
  const plan = core.createPlan(project.id, `${input.projectName} plan`, `${keyPrefix}-plan`);

  // Pricing/accounts: zero-price placeholders are honest bookkeeping, not a claim
  // that the provider is free. Real cost comes from the provider's usage report.
  const plannerSpec = input.models.planner;
  const uniqueSpecs = new Map<string, ModelSpec>();
  for (const spec of [input.models.planner, input.models.reviewer ?? input.models.planner, input.models.builder]) uniqueSpecs.set(`${spec.providerId}|${spec.model}`, spec);
  const pricingFor = (spec: ModelSpec) => {
    const version = `${keyPrefix}-pricing-${spec.providerId}-${spec.model}`.slice(0, 60);
    // A retried plan must reuse the durable price row. The command input carries
    // the effective time, so re-creating it with a new clock value conflicts.
    const existing = kernel.store.atomic(tx => tx.list('pricing_snapshots').find(price => price.provider === spec.providerId && price.modelId === spec.model && price.pricingVersion === version));
    if (existing) return existing;
    return budget.createPricing({
      provider: spec.providerId, modelId: spec.model, currency: 'USD', unitsPerCurrency: 1000000,
      inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(),
      pricingVersion: version,
      verification: 'UNVERIFIED', pricingSource: 'OPERATOR_DECLARED_PRICING_PENDING',
    }, version);
  };
  const pricing = new Map([...uniqueSpecs.values()].map(spec => [`${spec.providerId}|${spec.model}`, pricingFor(spec)]));

  const unlimited = { currency: 'USD', unitsPerCurrency: 1000000, hardLimit: Number.MAX_SAFE_INTEGER, reservationLimit: Number.MAX_SAFE_INTEGER, warningThresholdBps: 8000, unknownCostPolicy: 'HOLD_AND_CONTINUE' as const };
  const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, ...unlimited }, `${keyPrefix}-project-budget`);
  const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [
    role, budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: role, parentId: projectAccount.id, ...unlimited }, `${keyPrefix}-budget-${role}`).id,
  ])) as unknown as BootstrapResult['budgets'];

  const generate = deps.generateOverride ?? (async (prompt: string) => {
    // Only a real Planner call needs a credential; the documented test seam does not.
    ensure(process.env[plannerSpec.credentialEnv] !== undefined && process.env[plannerSpec.credentialEnv]!.length > 0,
      'BOOTSTRAP_PLANNER_CREDENTIAL', `Planner credential ${plannerSpec.credentialEnv} is required to generate a plan`);
    const planner = new PlanningInvocationService({
      kernel, evidence, budget,
      provider: new HttpModelProvider({
        id: plannerSpec.providerId, kind: 'compatible', protocol: 'chat-completions',
        base_url: plannerSpec.baseUrl, secret_ref: plannerSpec.credentialEnv,
        capabilities: { streaming: true, streaming_usage: true, json_object: false, reasoning: false },
        allow_loopback_http: new URL(plannerSpec.baseUrl).hostname === '127.0.0.1',
        ...(plannerSpec.acceptResponseModel ? { accept_response_model: plannerSpec.acceptResponseModel } : {}),
      }, reference => process.env[reference]),
      providerId: plannerSpec.providerId, modelId: plannerSpec.model, requestedModel: plannerSpec.model,
      projectId: project.id, pricingSnapshotId: pricing.get(`${plannerSpec.providerId}|${plannerSpec.model}`)!.id,
      executionRoleId: 'planner', maxOutputTokens: deps.plannerMaxOutputTokens ?? 16384, estimatedInputTokens: 30000, timeoutMs: 900000,
    });
    const generated = await planner.generate(prompt, `${keyPrefix}/plan-proposal/${project.id}`);
    const usage = generated.usage && typeof generated.usage === 'object'
      ? {
          inputTokens: Number((generated.usage as { inputTokens?: number }).inputTokens ?? 0),
          outputTokens: Number((generated.usage as { outputTokens?: number }).outputTokens ?? 0),
          cachedTokens: Number((generated.usage as { cachedTokens?: number }).cachedTokens ?? 0),
        }
      : null;
    return {
      text: generated.text, provider: plannerSpec.providerId, model: plannerSpec.model,
      usage, usageSource: usage ? 'PROVIDER_RESPONSE' : 'UNAVAILABLE',
    };
  });


  return { core, kernel, evidence, project, plan, budgets, plannerSpec, generate };
}

/** Creates the project, plan, roles, budgets and one approved PlanVersion from a
 * real Planner call. Nothing is started: the returned ids are what `run` needs.
 *
 * This is the same path Phase 4D used for a real night run, with the business
 * specifics parameterised instead of hard-coded. */
export async function bootstrapProject(db: DatabaseSync, rawInput: unknown, deps: BootstrapDeps, keyPrefix = 'agentflow'): Promise<BootstrapResult> {
  const input = BootstrapInputSchema.parse(rawInput);
  const runtime = deps.runtime ?? defaultRuntime;
  ensure(existsSync(input.repositoryPath), 'BOOTSTRAP_REPO_MISSING', `Repository does not exist: ${input.repositoryPath}`);
  git(input.repositoryPath, ['rev-parse', 'HEAD']);

  for (const directory of [deps.evidenceRoot, deps.worktreesRoot, deps.integrationRoot]) mkdirSync(directory, { recursive: true });

  const { core, kernel, project, plan, budgets, plannerSpec, generate } = planningSession(db, input, deps, keyPrefix);
  const checks = loadPinnedChecks(input.repositoryPath, input.checks);


  const request: PlanProposalRequest = {
    projectId: project.id, goal: input.goal, requirements: input.requirements, writablePaths: input.writablePaths,
    checks: checks.map(check => ({ checkId: check.checkId, testPath: check.testPath, requirements: check.requirements, description: check.description })),
    sourceFiles: listSourceFiles(input.repositoryPath, input.sourcePaths),
    testFiles: checks.map(check => ({ path: check.testPath, content: check.content.slice(0, 3900) })),
    policy: { minTasks: input.policy.minTasks, maxTasks: input.policy.maxTasks, rejectOverlappingDeliverables: true, maxExpectedOutputsPerTask: 3 },
    maxRevisions: input.maxRevisions,
  };

  const proposalKey = `${keyPrefix}/plan-proposal/${project.id}`;
  const record = await new PlanProposalService({ kernel, generate }).propose(request, proposalKey);
  ensure(record.proposal.tasks.length >= 2, 'BOOTSTRAP_TASKS', `The Planner returned ${record.proposal.tasks.length} Task(s); at least 2 are required for a milestone`);

  // Milestones: one per leading Task plus an integration milestone. Grouping is
  // deliberately simple and deterministic.
  const taskKeys = record.proposal.tasks.map(task => task.key);
  const firstCount = Math.max(1, Math.floor(taskKeys.length / 2));
  const groups = [taskKeys.slice(0, firstCount), taskKeys.slice(firstCount)];
  const milestoneKeys = groups.map((_, index) => `M${index + 1}`);
  const allOutputs = [...new Set(record.proposal.tasks.flatMap(task => task.expectedOutputs))];

  const contract = {
    projectId: project.id, version: 1, originalGoalReference: `${keyPrefix}-goal`, goalStatement: record.proposal.goal,
    inScope: [...input.writablePaths], outOfScope: ['tests', 'runtime', 'data', ...(input.writablePaths.includes('package.json') ? [] : ['package.json'])],
    createPaths: allOutputs.filter(path => !existsSync(join(input.repositoryPath, path))),
    requiredDeliverables: ['delivery'],
    milestoneRequirements: [...milestoneKeys, 'INTEGRATION'],
    integrationRequirements: ['INTEGRATION_MERGE'], finalAcceptanceCriteria: ['RUN_TESTS'],
    requiredToolCapabilities: [], workflowPolicyReference: `${keyPrefix}-workflow`, workspacePolicyReference: `${keyPrefix}-workspace`,
    budgetPolicyReference: `${keyPrefix}-monitor-only`, securityPolicyReference: `${keyPrefix}-security`,
    humanFinalApprovalRequired: true, supersedesReference: null,
  };
  const coverage = {
    projectId: project.id,
    criteria: (['RUN_TESTS', 'INTEGRATION_MERGE'] as const).map(criterion => ({
      criterion, taskKeys,
      artifacts: record.proposal.tasks.flatMap(task => task.expectedOutputs.map(snapshotPath => ({ taskKey: task.key, snapshotPath }))),
      checks: record.proposal.tasks.flatMap(task => task.requiredChecks.map(checkId => ({ taskKey: task.key, checkId }))),
    })),
  };
  const policy = {
    projectId: project.id,
    integrationChecks: [{ id: 'integration-evidence-v1', criterion: 'INTEGRATION_MERGE' }, { id: 'project-suite-v1', criterion: 'RUN_TESTS' }],
    deliverables: [{ name: 'delivery', paths: allOutputs }],
    milestones: [
      ...groups.map((group, index) => ({
        key: milestoneKeys[index]!, taskKeys: [...group],
        criteria: [{ criterion: `${input.milestoneTitles[index] ?? `Milestone ${index + 1}`} accepted`, coverageCriteria: ['RUN_TESTS'] }],
      })),
      { key: 'INTEGRATION', taskKeys: [...taskKeys], criteria: [{ criterion: 'protected project suites pass', coverageCriteria: ['RUN_TESTS', 'INTEGRATION_MERGE'] }] },
    ],
  };
  const contractSnap = {
    expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION', 'AGENT_CANCEL'] as string[], requiredOperationTypes: ['AGENT_DISPATCH'],
    minimumSuccessfulOperations: { AGENT_DISPATCH: 1, MODEL_INVOCATION: 1 }, maximumOperationCount: 200,
    requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'],
    expectedOutputCount: allOutputs.length,
    completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
  };
  const taskContract = (task: PlanProposal['tasks'][number]) => ({
    ...contractSnap, expectedOutputCount: task.expectedOutputs.length,
    inputManifest: task.expectedOutputs.map((path, index) => {
      const absolute = join(input.repositoryPath, path);
      return { id: `baseline-${index}`, contentHash: existsSync(absolute) ? sha256(readFileSync(absolute)) : sha256(`missing:${path}`) };
    }),
  });

  const snapshot = {
    requirements: [...record.proposal.requirements, 'delivery-contract-sha256:' + runtime.hash(contract), 'delivery-coverage-sha256:' + runtime.hash(coverage), 'delivery-formal-policy-sha256:' + runtime.hash(policy)],
    tasks: record.proposal.tasks.map(task => ({
      key: task.key, title: task.title, requirementIds: [...task.requirementIds], expectedOutputs: [...task.expectedOutputs],
      requiredChecks: [...task.requiredChecks], reviewerRequired: task.reviewerRequired, executionContract: taskContract(task),
    })),
    dependencies: record.proposal.tasks.flatMap(task => task.dependencies.map(predecessor => ({ predecessor, successor: task.key, kind: 'task_completed' as const }))),
    milestones: [
      ...groups.map((group, index) => ({ key: milestoneKeys[index]!, title: input.milestoneTitles[index] ?? `Milestone ${index + 1}`, criteria: [`${input.milestoneTitles[index] ?? `Milestone ${index + 1}`} accepted`], taskKeys: [...group] })),
      { key: 'INTEGRATION', title: 'Integrated delivery', criteria: ['protected project suites pass'], taskKeys: [...taskKeys] },
    ],
  };
  const version = core.createVersion(plan.id, null, snapshot as never, `${keyPrefix}-version`);
  const tasks = core.tasks(version.id);
  ensure(tasks.length >= 2, 'BOOTSTRAP_TASKS', 'The created PlanVersion must contain at least two Tasks');

  // Roles: Builder executes through the DSH adapter; the other roles are Host-side
  // model calls. One contract per role, scoped to these Tasks.
  const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
  // A durable setup step needs capability declarations, not an executable worker.
  // The real SessionProcessAdapter is registered by the Host at run time.
  await registry.registerAdapter(new ProfileDeclarationAdapter());
  const aliases = ['closure', ...record.proposal.tasks.map(task => `wt-${task.key}`)];
  const builderSpec = input.models.builder;
  const profile = registry.registerProfile({
    agentId: 'builder', agentName: `${builderSpec.model} Builder`, adapterType: 'deepseek-harness', contractVersion: '1',
    runtimeProfile: 'autonomy', defaultModel: `["${builderSpec.providerId}","${builderSpec.model}"]`, agentPreset: null,
    requiredCapabilities: ['session_creation', 'task_submission'],
    permissionScope: { projectIds: [project.id], workspaceAliases: aliases, allowPathDisclosure: true, readArtifacts: true },
    concurrencyLimit: 1, timeoutPolicy: { requestMs: 900000, cancelMs: 10000 }, enabled: true,
  }, `${keyPrefix}-profile`);
  const plannerProfileId = profileIdFor(plannerSpec);
  const builderProfileId = profileIdFor(builderSpec);
  const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
    const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
    const registered = registry.registerRoleContract(defaultRoleContractConfig(type, {
      project_id: project.id, role_id,
      permission_scope: { task_ids: tasks.map(item => item.id), workspace_aliases: aliases, read_roots: [deps.worktreesRoot], write_roots: type === 'BUILDER' ? [deps.worktreesRoot] : [] },
      execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
      model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: [type === 'BUILDER' ? builderProfileId : plannerProfileId], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
      escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 50 },
      context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
    }), `${keyPrefix}-role-${role_id}`);
    return [role_id, registered.id];
  })) as unknown as BootstrapResult['roles'];

  // The integration branch is created once from the repository's current HEAD.
  const baseCommit = git(input.repositoryPath, ['rev-parse', 'HEAD']);
  const integrationBranch = 'agentflow-integration/main';
  const existingBranchCommit = (() => { try { return git(input.repositoryPath, ['rev-parse', '--verify', integrationBranch]); } catch { return null; } })();
  // The branch may already exist from an earlier project on this repository. That
  // must not leave a new data root with an empty integration directory: the
  // worktree itself is what the integration coordinator operates on.
  // `--is-inside-work-tree` is true for *any* subdirectory of a repository, so an
  // empty `.agentflow/integration` directory counted as ready and the worktree was
  // never created. Compare the resolved toplevel instead.
  const integrationReady = (() => {
    try { return realpathSync(git(deps.integrationRoot, ['rev-parse', '--show-toplevel'])) === realpathSync(deps.integrationRoot); }
    catch { return false; }
  })();
  if (!integrationReady) {
    git(input.repositoryPath, ['worktree', 'prune']);
    // A branch left over from an earlier project pins that project's base commit.
    // This data root has no integration history yet, so the branch is re-pointed at
    // the approved base commit instead of becoming the baseline of every worktree.
    // The previous commits stay in the repository; only the ref moves.
    if (existingBranchCommit && existingBranchCommit !== baseCommit) git(input.repositoryPath, ['branch', '-f', integrationBranch, baseCommit]);
    if (existingBranchCommit) git(input.repositoryPath, ['worktree', 'add', deps.integrationRoot, integrationBranch]);
    else git(input.repositoryPath, ['worktree', 'add', '-b', integrationBranch, deps.integrationRoot, baseCommit]);
  }

  return {
    projectId: project.id, planId: plan.id, planVersionId: version.id, planHash: version.contentHash,
    repositoryPath: input.repositoryPath, baseCommit, worktreesRoot: deps.worktreesRoot,
    integrationRoot: deps.integrationRoot, integrationBranch, roles, budgets,
    taskKeys: [...taskKeys], milestones: groups.map((group, index) => ({ key: milestoneKeys[index]!, taskKeys: [...group] })),
    proposal: record.proposal,
    planning: { provider: plannerSpec.providerId, model: plannerSpec.model, revisions: record.revisions, usageSource: String((record.model as { usageSource?: string }).usageSource ?? 'PROVIDER_RESPONSE') },
    formal: { contract: contract as unknown as Record<string, unknown>, coverage: coverage as unknown as Record<string, unknown>, policy: policy as unknown as Record<string, unknown> },
    expectedPathsByTask: Object.fromEntries(record.proposal.tasks.map(task => [task.key, [...task.expectedOutputs]])),
  };
}

/** Generated facts the run needs. Written next to the config, never hand-edited. */
export const AgentFlowStateSchema = z.strictObject({
  version: z.literal(1),
  generatedAt: z.string().min(1),
  projectId: z.string().uuid(),
  planId: z.string().uuid(),
  planVersionId: z.string().uuid(),
  planHash: z.string().min(1),
  repositoryPath: z.string().min(1),
  baseCommit: z.string().min(1),
  worktreesRoot: z.string().min(1),
  integrationRoot: z.string().min(1),
  integrationBranch: z.string().min(1),
  roles: z.record(z.string(), z.string()),
  budgets: z.record(z.string(), z.string()),
  taskKeys: z.array(z.string()),
  milestones: z.array(z.strictObject({ key: z.string(), taskKeys: z.array(z.string()) })),
  expectedPathsByTask: z.record(z.string(), z.array(z.string())),
  formal: z.strictObject({ contract: z.record(z.string(), z.unknown()), coverage: z.record(z.string(), z.unknown()), policy: z.record(z.string(), z.unknown()) }),
});
export type AgentFlowState = z.infer<typeof AgentFlowStateSchema>;

export function toAgentFlowState(result: BootstrapResult, now: string): AgentFlowState {
  return AgentFlowStateSchema.parse({
    version: 1, generatedAt: now,
    projectId: result.projectId, planId: result.planId, planVersionId: result.planVersionId, planHash: result.planHash,
    repositoryPath: result.repositoryPath, baseCommit: result.baseCommit,
    worktreesRoot: result.worktreesRoot, integrationRoot: result.integrationRoot, integrationBranch: result.integrationBranch,
    roles: result.roles, budgets: result.budgets, taskKeys: result.taskKeys, milestones: result.milestones,
    expectedPathsByTask: result.expectedPathsByTask, formal: result.formal,
  });
}
