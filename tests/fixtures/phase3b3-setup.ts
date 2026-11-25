import { execFileSync } from 'node:child_process';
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
import { AttemptService } from '../../src/application/execution/attempts.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { ExecutionGate } from '../../src/application/execution/gate.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import type { AgentAdapter, AdapterSession } from '../../src/ports/agent-adapter.js';
import type { AgentCapability, AgentObservation, AgentTaskResult, AgentTaskSubmission, AgentBinding } from '../../src/domain/agents/models.js';
import type { Task, PlanVersion } from '../../src/domain/models.js';
import type { PriceWindowPolicyInput } from '../../src/application/pricing/price-windows.js';

export interface B3TaskSpec { readonly key: string; readonly deps?: readonly string[]; readonly costPolicy?: 'IMMEDIATE' | 'DISCOUNT_PREFERRED' | 'DISCOUNT_REQUIRED'; readonly costDeadlineAt?: string }
export interface B3SetupOptions {
  readonly tasks: readonly B3TaskSpec[];
  readonly withIntegration?: boolean;
  readonly formal?: boolean;
  readonly gateTaskKey?: string;
  readonly cost?: { readonly policy: Omit<PriceWindowPolicyInput, 'pricingSnapshotId'>; readonly estimatedInputTokens?: number; readonly estimatedOutputTokens?: number };
  readonly reviewModeByTask?: Readonly<Record<string, string>>;
  readonly modesByTask?: Readonly<Record<string, string>>;
  readonly artifactNameByTask?: Readonly<Record<string, string>>;
  readonly peerDelayMs?: number;
  readonly repair?: { maxRepairsPerTask?: number; maxRepairsPerRun?: number; maxAttemptsPerTask?: number; perTask?: Readonly<Record<string, number>> };
  /** Exact opaque model value a real DSH Builder profile must bind; setup default stays the Fake value. */
  readonly builderModel?: string;
}
export interface B3Setup {
  readonly directory: string; readonly dbPath: string; readonly db: ReturnType<typeof openDatabase>;
  readonly core: Core; readonly kernel: ExecutionKernel; readonly evidence: EvidenceService; readonly attempts: AttemptService; readonly budget: BudgetService; readonly gate: ExecutionGate;
  readonly projectId: string; readonly planId: string; readonly version: PlanVersion; readonly tasks: readonly Task[];
  readonly roles: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>; readonly budgets: Readonly<Record<'pm' | 'planner' | 'builder' | 'reviewer', string>>;
  readonly profileId: string; readonly workspaceRoot: string; readonly evidenceRoot: string;
  readonly repositoryRoot: string; readonly worktreesRoot: string; readonly integrationRoot: string | null; readonly baseCommit: string;
  readonly integration: { root: string; branch: string; check: { executable: string; args: string[]; timeoutMs: number } } | null;
  readonly repair: { maxRepairsPerTask: number; maxRepairsPerRun: number; maxAttemptsPerTask: number; perTask?: Record<string, number> };
  readonly formalConfig: { contract: unknown; coverage: unknown; policy: unknown } | null;
  readonly costScheduling: Record<string, unknown> | null;
  readonly options: B3SetupOptions;
  close(): void;
}
export const ARTIFACT_CHECK_SCRIPT = "const fs=require('node:fs'),vm=require('node:vm');let n=0;for(const f of fs.readdirSync('.')){if(!f.endsWith('.json'))continue;const x=JSON.parse(fs.readFileSync(f,'utf8'));if(!x.inputId||!x.inputHash)process.exit(1);if(x.name&&x.source&&/\\.(c?js)$/.test(x.name))new vm.Script(x.source,{filename:x.name});n++}if(n<1)process.exit(2);";
const CAPABILITY_NAMES = ['session_creation', 'session_resume', 'session_close', 'task_submission', 'event_streaming', 'task_status_query', 'task_result_query', 'task_cancellation', 'model_selection', 'agent_preset_selection', 'usage_reporting', 'operation_reconciliation', 'artifact_export', 'execution_log_export', 'event_replay', 'idempotent_submission'] as const;
/** Setup-only adapter declaration. The real ACP adapter belongs to the process
 * that actually executes the run. */
export class SetupDeclarationAdapter implements AgentAdapter {
  readonly id = 'deepseek-harness'; readonly contractVersion = '1' as const;
  private readonly capabilities: readonly AgentCapability[] = CAPABILITY_NAMES.map(name => ({ name, support: 'SUPPORTED' as const, version: '1', evidenceSource: 'LOCAL_POLICY' as const, evidence: 'Declared for durable setup only', limitations: [], runtimeVerified: false }));
  async initialize(): Promise<readonly AgentCapability[]> { return this.capabilities; }
  describeCapabilities(): readonly AgentCapability[] { return this.capabilities; }
  async createSession(): Promise<AdapterSession> { throw Error('SETUP_ONLY'); }
  async getSession() { return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'setup only' }; }
  async resumeSession(): Promise<AdapterSession> { throw Error('SETUP_ONLY'); }
  async closeSession() { return { confirmed: false, detail: 'setup only' }; }
  async getSessionStatus() { return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'setup only' }; }
  async submitTask(_input: { localDispatchId: string; internalSessionId: string; sessionId: string; connectionEpoch: number; binding: AgentBinding; prompt: string; timeoutMs: number }): Promise<AgentTaskSubmission> { throw Error('SETUP_ONLY'); }
  async getTaskStatus() { return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'setup only' }; }
  async getTaskResult(): Promise<AgentTaskResult> { throw Error('SETUP_ONLY'); }
  streamTaskEvents(_listener: (observation: AgentObservation, raw: unknown) => void) { return () => { }; }
  async cancelTask() { return { status: 'CANCEL_UNKNOWN' as const, detail: 'setup only' }; }
  dispose(): void { }
}
function git(repository: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
}
export async function setupAutonomyProject(options: B3SetupOptions): Promise<B3Setup> {
  const directory = mkdtempSync(join(tmpdir(), 'agentflow-3b3-')), dbPath = join(directory, 'core.db'), workspaceRoot = join(directory, 'workspace'), evidenceRoot = join(directory, 'evidence');
  mkdirSync(workspaceRoot); mkdirSync(evidenceRoot);
  const db = openDatabase(dbPath, 20000); migrate(db); migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime), evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot));
  const attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence), gate = new ExecutionGate(kernel, evidence, attempts);
  const project = core.createProject({ name: 'Phase 3B-3 Project', repositoryPath: workspaceRoot }, 'b3-project');
  const plan = core.createPlan(project.id, 'Phase 3B-3 plan', 'b3-plan');
  const contract = {
    expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION', 'AGENT_CANCEL'] as string[], requiredOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION'],
    minimumSuccessfulOperations: { AGENT_DISPATCH: 2, MODEL_INVOCATION: 5 }, maximumOperationCount: 20,
    requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: 1,
    completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
    inputManifest: [{ id: 'file-0', contentHash: 'a'.repeat(64) }],
  };
  const spec = (key: string, costPolicy?: string, costDeadlineAt?: string) => ({ key, title: `Artifact ${key}`, requirementIds: ['R1'], expectedOutputs: [`${key}.json`], requiredChecks: ['artifact-test'], reviewerRequired: true, executionContract: contract, ...(costPolicy ? { costPolicy } : {}), ...(costDeadlineAt ? { costDeadlineAt } : {}), ...(key === options.gateTaskKey ? { integrationGate: 'integration' } : {}) });
  const keys = options.tasks.map(task => task.key);
  const snapshot = { requirements: ['R1'] as string[], tasks: options.tasks.map(task => spec(task.key, task.costPolicy, task.costDeadlineAt)), dependencies: options.tasks.flatMap(task => (task.deps ?? []).map(predecessor => ({ predecessor, successor: task.key, kind: 'task_completed' as const }))), milestones: [] as { key: string; title: string; criteria: string[]; taskKeys: string[] }[] };
  let formalConfig: B3Setup['formalConfig'] = null;
  if (options.formal) {
    const formalContract = {
      projectId: project.id, version: 1, originalGoalReference: 'request', goalStatement: 'autonomous artifact delivery', inScope: ['artifact'], outOfScope: [],
      requiredDeliverables: ['output'], milestoneRequirements: ['MODEL', 'FEATURE', 'DELIVERY'], integrationRequirements: ['run'], finalAcceptanceCriteria: ['works'],
      requiredToolCapabilities: [], workflowPolicyReference: 'w', workspacePolicyReference: 'ws', budgetPolicyReference: 'b', securityPolicyReference: 's',
      humanFinalApprovalRequired: true, supersedesReference: null,
    };
    const rule = { taskKeys: keys, artifacts: keys.map(taskKey => ({ taskKey, snapshotPath: taskKey + '.json' })), checks: keys.map(taskKey => ({ taskKey, checkId: 'artifact-test' })) };
    const coverage = { projectId: project.id, criteria: [{ criterion: 'run', ...rule }, { criterion: 'works', ...rule }] };
    snapshot.milestones.push(
      { key: 'MODEL', title: 'Model', criteria: ['model verified'], taskKeys: ['files', 'files2'] },
      { key: 'FEATURE', title: 'Feature', criteria: ['CLI verified'], taskKeys: ['files3', 'files4'] },
      { key: 'DELIVERY', title: 'Delivery', criteria: ['delivery verified'], taskKeys: ['files5'] },
    );
    const formalPolicy = { projectId: project.id, integrationChecks: [{ id: 'json-artifacts-v1', criterion: 'run' }, { id: 'mini-cli-v1', criterion: 'works' }], deliverables: [{ name: 'output', paths: keys.map(key => key + '.json') }], milestones: [{ key: 'MODEL', taskKeys: ['files', 'files2'], criteria: [{ criterion: 'model verified', coverageCriteria: ['run'] }] }, { key: 'FEATURE', taskKeys: ['files3', 'files4'], criteria: [{ criterion: 'CLI verified', coverageCriteria: ['works'] }] }, { key: 'DELIVERY', taskKeys: ['files5'], criteria: [{ criterion: 'delivery verified', coverageCriteria: ['works'] }] }] };
    snapshot.requirements.push('delivery-contract-sha256:' + runtime.hash(formalContract), 'delivery-coverage-sha256:' + runtime.hash(coverage), 'delivery-formal-policy-sha256:' + runtime.hash(formalPolicy));
    formalConfig = { contract: formalContract, coverage, policy: formalPolicy };
  }
  const version = core.createVersion(plan.id, null, snapshot as never, 'b3-version');
  core.approveVersion(version.id, version.rowVersion, version.contentHash, 'owner', 'b3-approval');
  core.activateVersion(version.id, null, 'b3-activate');
  core.refreshReadiness(version.id, 'b3-ready');
  const tasks = core.tasks(version.id);
  // A real temporary repository is the only Worktree source. The user's project
  // repository is never initialized, cleaned or reset here.
  const repositoryRoot = join(directory, 'git-repo'); mkdirSync(repositoryRoot);
  git(repositoryRoot, ['init', '-b', 'main']);
  writeFileSync(join(repositoryRoot, 'README.md'), '# Temporary controlled repository\n');
  git(repositoryRoot, ['add', 'README.md']);
  git(repositoryRoot, ['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'initial']);
  const baseCommit = git(repositoryRoot, ['rev-parse', 'HEAD']);
  const worktreesRoot = join(directory, 'worktrees'); mkdirSync(worktreesRoot);
  let integration: B3Setup['integration'] = null;
  if (options.withIntegration) {
    const root = join(worktreesRoot, 'integration');
    git(repositoryRoot, ['worktree', 'add', '-b', 'agentflow-integration/main', root, baseCommit]);
    integration = { root, branch: 'agentflow-integration/main', check: { executable: process.execPath, args: ['-e', ARTIFACT_CHECK_SCRIPT], timeoutMs: 5000 }, ...(formalConfig ? { formal: formalConfig } : {}) } as B3Setup['integration'];
  }
  const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
  await registry.registerAdapter(new SetupDeclarationAdapter());
  const aliases = ['closure', ...['files', 'files2', 'files3', 'files4', 'files5'].map(key => `wt-${key}`)];
  const profile = registry.registerProfile({ agentId: 'builder', agentName: 'Autonomous Fake Builder', adapterType: 'deepseek-harness', contractVersion: '1', runtimeProfile: 'autonomy', defaultModel: options.builderModel ?? 'fake/model', agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission'], permissionScope: { projectIds: [project.id], workspaceAliases: aliases, allowPathDisclosure: true, readArtifacts: true }, concurrencyLimit: 8, timeoutPolicy: { requestMs: 2000, cancelMs: 100 }, enabled: true }, 'autonomy-profile');
  const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
    const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
    const contract_ = registry.registerRoleContract(defaultRoleContractConfig(type, {
      project_id: project.id, role_id, permission_scope: { task_ids: tasks.map(task => task.id), workspace_aliases: aliases, read_roots: [workspaceRoot, worktreesRoot], write_roots: type === 'BUILDER' ? [worktreesRoot] : [] },
      execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
      model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: ['fake'], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
      escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 20 },
      context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
    }), `autonomy-role-${role_id}`);
    return [role_id, contract_.id];
  })) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  const cost = options.cost, policyRates = cost?.policy.rates.peak;
  const sourcePricing = cost
    ? { inputPrice: policyRates!.cacheMiss, outputPrice: policyRates!.output, cachedInputPrice: policyRates!.cacheHit, tokensPerPriceUnit: 1000000, effectiveAt: new Date(Date.parse(cost.policy.effectiveFrom) - 86400000).toISOString(), effectiveTo: cost.policy.effectiveUntil, verification: 'VERIFIED' as const, pricingSource: 'VERIFIED_TEST_REFERENCE' }
    : { inputPrice: 1, outputPrice: 1, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now() };
  const sourceSnapshot = budget.createPricing({ provider: 'provider', modelId: options.builderModel ?? 'fake/model', currency: 'USD', unitsPerCurrency: 1000000, ...sourcePricing, pricingVersion: 'autonomy-price' }, 'autonomy-price');
  const costScheduling = cost ? {
    enabled: true, policy: { ...cost.policy, pricingSnapshotId: sourceSnapshot.id }, modelProfileId: 'fake',
    estimatedInputTokens: cost.estimatedInputTokens ?? 2000, estimatedOutputTokens: cost.estimatedOutputTokens ?? 200,
  } as unknown as Record<string, unknown> : null;
  const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10000000, reservationLimit: 10000000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, 'autonomy-project-budget');
  const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [role, budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: role, parentId: projectAccount.id, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10000000, reservationLimit: 10000000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, `autonomy-budget-${role}`).id])) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;
  return {
    directory, dbPath, db, core, kernel, evidence, attempts, budget, gate, projectId: project.id, planId: plan.id, version, tasks, roles, budgets,
    profileId: profile.id, workspaceRoot, evidenceRoot, repositoryRoot, worktreesRoot, integrationRoot: integration?.root ?? null, baseCommit, integration,
    repair: { maxRepairsPerTask: options.repair?.maxRepairsPerTask ?? 1, maxRepairsPerRun: options.repair?.maxRepairsPerRun ?? 20, maxAttemptsPerTask: options.repair?.maxAttemptsPerTask ?? 3, ...(options.repair?.perTask ? { perTask: { ...options.repair.perTask } } : {}) },
    formalConfig, costScheduling,
    options, close: () => db.close(),
  };
}
/** JSON handed to the separate host process. */
export function childConfig(setup: B3Setup, overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', profileId: setup.profileId,
    roles: setup.roles, budgets: setup.budgets,
    worktrees: { repositoryRoot: setup.repositoryRoot, root: setup.worktreesRoot, baseCommit: setup.baseCommit, expectedPathsByTask: Object.fromEntries(setup.tasks.map(task => [task.spec.key, [task.spec.key + '.json']])) },
    integration: setup.integration, repair: setup.repair, maxConcurrentTasks: 1, formal: setup.formalConfig, costScheduling: setup.costScheduling,
    peer: { delayMs: setup.options.peerDelayMs ?? 40, modesByTask: setup.options.modesByTask ?? {}, artifactNameByTask: setup.options.artifactNameByTask ?? {}, stateFile: join(setup.directory, 'sessions.json') },
    reviewModeByTask: setup.options.reviewModeByTask ?? {},
    ...overrides,
  };
}
export const taskKeyOf = (setup: B3Setup, taskId: string | null | undefined): string | null => setup.tasks.find(task => task.id === taskId)?.spec.key ?? null;
