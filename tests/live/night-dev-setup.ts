// Phase 4D Night Dev onboarding: one real Planner call, one trusted approval,
// one approved PlanVersion, one isolated repository and one Host config.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { openDatabase, migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from '../../src/infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { LocalEvidenceFiles } from '../../src/infrastructure/evidence/local-files.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { Core } from '../../src/application/core.js';
import { loadApprovalSecret, recordPlanApproval } from '../../src/application/security/approval-token.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { EvidenceService } from '../../src/application/execution/evidence.js';
import { BudgetService } from '../../src/application/execution/budget.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import { PlanProposalService, assertPlanProposalApproved, recordPlanProposalApproval, type PlanProposalRequest } from '../../src/application/autonomy/plan-proposal.js';
import { PlanningInvocationService } from '../../src/application/autonomy/planning-invocation.js';
import { HttpModelProvider } from '../../src/infrastructure/adapters/model-provider.js';
import type { PlanProposal } from '../../src/application/autonomy/planning.js';
import { SetupDeclarationAdapter } from '../fixtures/phase3b3-setup.js';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const ManifestSchema = z.strictObject({
  sourceRoot: z.string().min(1), directory: z.string().min(1), dataRoot: z.string().min(1), repoRoot: z.string().min(1),
  projectName: z.string().min(1), goal: z.string().min(1),
  requirements: z.array(z.string().min(1)).min(1).max(64), writablePaths: z.array(z.string().min(1)).min(1).max(64),
  sourcePaths: z.array(z.string().min(1)).min(1).max(64),
  checks: z.array(z.strictObject({ testPath: z.string().min(1), requirements: z.array(z.string().min(1)).min(1), description: z.string().min(1) })).min(1).max(16),
  milestoneTitles: z.array(z.string().min(1)).min(2).max(8),
  provider: z.strictObject({ route: z.string().min(1), model: z.string().min(1), baseUrl: z.string().url(), credentialEnv: z.string().min(1) }),
  night: z.strictObject({ timezone: z.string().min(1), start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/) }),
  dsh: z.strictObject({ executable: z.string().min(1), entry: z.string().min(1), dshHome: z.string().min(1) }),
  egressUpstreamOrigin: z.string().url(),
  isolationProof: z.string().min(1),
});
type Manifest = z.infer<typeof ManifestSchema>;
const manifest: Manifest = ManifestSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as unknown);
for (const path of [manifest.directory, manifest.dataRoot, manifest.repoRoot]) mkdirSync(path, { recursive: true });
const evidenceRoot = join(manifest.dataRoot, 'evidence'), workspaceRoot = join(manifest.dataRoot, 'workspace');
mkdirSync(evidenceRoot, { recursive: true }); mkdirSync(workspaceRoot, { recursive: true });
const dbPath = join(manifest.dataRoot, 'night.db');
if (existsSync(dbPath)) throw new Error(`NIGHT_SETUP_DB_EXISTS: ${dbPath}`);

// The isolated repo is a fresh Git history built from the approved source copy.
cpSync(manifest.sourceRoot, manifest.repoRoot, { recursive: true, force: true, filter: source => !source.includes(`${join('', '.git')}`) && !source.endsWith('__pycache__') });
const git = (args: readonly string[]): string => execFileSync('git', ['-C', manifest.repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, windowsHide: true }).trim();
git(['init', '-b', 'main']); git(['config', 'core.autocrlf', 'false']); git(['config', 'core.eol', 'lf']); git(['add', '-A']);
git(['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'Approved isolated baseline for Night Dev']);
const baseCommit = git(['rev-parse', 'HEAD']);
const worktreesRoot = join(manifest.dataRoot, 'worktrees'), integrationRoot = join(manifest.dataRoot, 'integration'), integrationBranch = 'agentflow-integration/main';
mkdirSync(worktreesRoot, { recursive: true });
git(['worktree', 'add', '-b', integrationBranch, integrationRoot, baseCommit]);

const db = openDatabase(dbPath, 20000); migrate(db, acceptanceMigrations);
const core = new Core(new SqliteUnitOfWork(db), runtime), kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot)), budget = new BudgetService(kernel, evidence);
const project = core.createProject({ name: manifest.projectName, repositoryPath: manifest.repoRoot }, 'phase4d-project');
const plan = core.createPlan(project.id, 'Phase 4D Night Dev plan', 'phase4d-plan');
const provider = manifest.provider;
const opaqueModel = `["${provider.route}","${provider.model}"]`;
const zero = { currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: runtime.now(), verification: 'UNVERIFIED' as const, pricingSource: 'FREE_TIER_NO_METERED_PRICE' };
const planningPrice = budget.createPricing({ ...zero, provider: provider.route, modelId: provider.model, pricingVersion: 'phase4d-planner-free-tier' }, 'phase4d-planner-price');
budget.createPricing({ ...zero, provider: provider.route, modelId: opaqueModel, pricingVersion: 'phase4d-builder-free-tier' }, 'phase4d-builder-price');
const unlimited = { currency: 'USD', unitsPerCurrency: 1000000, hardLimit: Number.MAX_SAFE_INTEGER, reservationLimit: Number.MAX_SAFE_INTEGER, warningThresholdBps: 8000, unknownCostPolicy: 'HOLD_AND_CONTINUE' as const };
const projectAccount = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, ...unlimited }, 'phase4d-project-budget');
const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [role, budget.createAccount({ projectId: project.id, scope: 'ROLE', scopeId: role, parentId: projectAccount.id, ...unlimited }, `phase4d-budget-${role}`).id])) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;

const checks = manifest.checks.map(check => {
  const content = readFileSync(join(manifest.repoRoot, check.testPath), 'utf8');
  return { checkId: `pinned-test-v1-${sha256(content)}`, testPath: check.testPath, content, requirements: check.requirements, description: check.description };
});
/** The Planner sees an approved excerpt, never an unbounded source dump.
 * reporting.py is large; the excerpt starts at the method under change. */
const plannerExcerpt = (path: string): string => {
  const content = readFileSync(join(manifest.repoRoot, path), 'utf8');
  if (content.length <= 3900) return content;
  const anchor = content.indexOf('def metrics_summary'), start = anchor >= 0 ? Math.max(0, anchor - 900) : 0;
  return content.slice(start, start + 3900);
};
const request: PlanProposalRequest = {
  projectId: project.id, goal: manifest.goal, requirements: manifest.requirements, writablePaths: manifest.writablePaths,
  checks: checks.map(check => ({ checkId: check.checkId, testPath: check.testPath, requirements: check.requirements, description: check.description })),
  sourceFiles: manifest.sourcePaths.map(path => ({ path, content: plannerExcerpt(path) })),
  testFiles: checks.map(check => ({ path: check.testPath, content: check.content.slice(0, 3900) })),
  policy: { minTasks: 2, maxTasks: 3, rejectOverlappingDeliverables: true, maxExpectedOutputsPerTask: 3 }, maxRevisions: 2,
};
if (!process.env[provider.credentialEnv]) throw new Error(`NIGHT_PROVIDER_CREDENTIAL_MISSING:${provider.credentialEnv}`);
const planner = new PlanningInvocationService({
  kernel, evidence, budget,
  provider: new HttpModelProvider({ id: 'modelscope-planner', kind: 'compatible', protocol: 'chat-completions', base_url: provider.baseUrl, secret_ref: provider.credentialEnv, capabilities: { streaming: true, streaming_usage: true, json_object: false, reasoning: false }, allow_loopback_http: false }, reference => process.env[reference]),
  providerId: provider.route, modelId: provider.model, requestedModel: provider.model, projectId: project.id,
  pricingSnapshotId: planningPrice.id, executionRoleId: 'planner', maxOutputTokens: 4096, estimatedInputTokens: 30000, timeoutMs: 900000,
});
const proposalKey = `auto/plan-proposal/${project.id}`, approvalKey = `auto/plan-approval/${project.id}`;
const record = await new PlanProposalService({ kernel, generate: prompt => planner.generate(prompt, proposalKey) }).propose(request, proposalKey);
const approval = recordPlanProposalApproval({ kernel }, { proposalKey, actor: 'human:phase4f-owner', note: 'Explicit trusted approval for the isolated Phase 4F Night Dev run' }, approvalKey);
const approved = assertPlanProposalApproved({ kernel }, proposalKey, approvalKey);
if (record.proposal.tasks.length < 2) throw new Error(`NIGHT_MILESTONES_REQUIRED: proposal returned ${record.proposal.tasks.length} Task(s)`);

const milestoneKey = (index: number): string => `M${index + 1}`;
const taskGroups = [record.proposal.tasks.slice(0, 1), record.proposal.tasks.slice(1)];
const allOutputs = [...new Set(record.proposal.tasks.flatMap(task => task.expectedOutputs))];
const milestoneKeys = taskGroups.map((_, index) => milestoneKey(index));
const contract = {
  projectId: project.id, version: 1, originalGoalReference: 'phase4d-night-dev', goalStatement: record.proposal.goal,
  inScope: [...manifest.writablePaths], outOfScope: ['tests', 'package.json', 'site-packages', 'runtime', 'data'],
  requiredDeliverables: ['quant-core-night'], milestoneRequirements: [...milestoneKeys, 'INTEGRATION'],
  integrationRequirements: ['INTEGRATION_MERGE'], finalAcceptanceCriteria: ['RUN_TESTS'],
  requiredToolCapabilities: [], workflowPolicyReference: 'phase4d-night-workflow', workspacePolicyReference: 'phase4d-night-workspace',
  budgetPolicyReference: 'phase4d-monitor-only', securityPolicyReference: 'phase4d-night-security',
  humanFinalApprovalRequired: true, supersedesReference: null,
};
const coverage = {
  projectId: project.id,
  criteria: (['RUN_TESTS', 'INTEGRATION_MERGE'] as const).map(criterion => ({
    criterion, taskKeys: record.proposal.tasks.map(task => task.key),
    artifacts: record.proposal.tasks.flatMap(task => task.expectedOutputs.map(snapshotPath => ({ taskKey: task.key, snapshotPath }))),
    checks: record.proposal.tasks.flatMap(task => task.requiredChecks.map(checkId => ({ taskKey: task.key, checkId }))),
  })),
};
const policy = {
  projectId: project.id,
  integrationChecks: [{ id: 'integration-evidence-v1', criterion: 'INTEGRATION_MERGE' }, { id: 'project-suite-v1', criterion: 'RUN_TESTS' }],
  deliverables: [{ name: 'quant-core-night', paths: allOutputs }],
  milestones: [
    ...taskGroups.map((group, index) => ({ key: milestoneKey(index), taskKeys: group.map(task => task.key), criteria: [{ criterion: `${manifest.milestoneTitles[index] ?? `Milestone ${index + 1}`} accepted`, coverageCriteria: ['RUN_TESTS'] }] })),
    { key: 'INTEGRATION', taskKeys: record.proposal.tasks.map(task => task.key), criteria: [{ criterion: 'protected project suites pass', coverageCriteria: ['RUN_TESTS', 'INTEGRATION_MERGE'] }] },
  ],
};
const contractSnap = {
  expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION', 'AGENT_CANCEL'] as string[], requiredOperationTypes: ['AGENT_DISPATCH'],
  minimumSuccessfulOperations: { AGENT_DISPATCH: 1, MODEL_INVOCATION: 1 }, maximumOperationCount: 200,
  requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: allOutputs.length,
  completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
  inputManifest: [{ id: 'approved-baseline', contentHash: sha256(readFileSync(join(manifest.repoRoot, manifest.writablePaths[0]!), 'utf8')) }],
};
const taskContract = (task: PlanProposal['tasks'][number]) => ({
  ...contractSnap, expectedOutputCount: task.expectedOutputs.length,
  inputManifest: task.expectedOutputs.map((path, index) => ({ id: `baseline-${index}`, contentHash: sha256(readFileSync(join(manifest.repoRoot, path), 'utf8')) })),
});
const snapshot = {
  requirements: [...approved.proposal.requirements, 'delivery-contract-sha256:' + runtime.hash(contract), 'delivery-coverage-sha256:' + runtime.hash(coverage), 'delivery-formal-policy-sha256:' + runtime.hash(policy)],
  tasks: record.proposal.tasks.map(task => ({ key: task.key, title: task.title, requirementIds: [...task.requirementIds], expectedOutputs: [...task.expectedOutputs], requiredChecks: [...task.requiredChecks], reviewerRequired: task.reviewerRequired, executionContract: taskContract(task) })),
  dependencies: record.proposal.tasks.flatMap(task => task.dependencies.map(predecessor => ({ predecessor, successor: task.key, kind: 'task_completed' as const }))),
  milestones: [
    ...taskGroups.map((group, index) => ({ key: milestoneKey(index), title: manifest.milestoneTitles[index] ?? `Milestone ${index + 1}`, criteria: [`${manifest.milestoneTitles[index] ?? `Milestone ${index + 1}`} accepted`], taskKeys: group.map(task => task.key) })),
    { key: 'INTEGRATION', title: 'Integrated delivery', criteria: ['protected project suites pass'], taskKeys: record.proposal.tasks.map(task => task.key) },
  ],
};
const version = core.createVersion(plan.id, null, snapshot as never, 'phase4d-version');
// Phase 5B: the trusted operator CLI may persist a plan-bound approval receipt.
// A real Host refuses to start that plan without this receipt.
const approvalToken = process.env.AGENTFLOW_APPROVAL_TOKEN;
if (approvalToken) {
  recordPlanApproval(kernel, approvalToken, loadApprovalSecret(), { project_id: project.id, plan_version_id: version.id, plan_hash: version.contentHash, scope: 'PLAN_APPROVAL' });
} else if (process.env.AGENTFLOW_REQUIRE_TRUSTED_APPROVAL === '1') {
  throw new Error('TRUSTED_APPROVAL_TOKEN_REQUIRED');
}
core.approveVersion(version.id, version.rowVersion, version.contentHash, `human:${approval.approvalId}`, 'phase4d-approval');
core.activateVersion(version.id, null, 'phase4d-activate'); core.refreshReadiness(version.id, 'phase4d-ready');
const tasks = core.tasks(version.id);
const store = new SqliteAgentStore(db), registry = new AgentRegistry(store, runtime);
await registry.registerAdapter(new SetupDeclarationAdapter());
const aliases = ['closure', ...record.proposal.tasks.map(task => `wt-${task.key}`)];
const profile = registry.registerProfile({
  agentId: 'builder', agentName: 'ModelScope Qwen Night Builder', adapterType: 'deepseek-harness', contractVersion: '1', runtimeProfile: 'autonomy',
  defaultModel: opaqueModel, agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission'],
  permissionScope: { projectIds: [project.id], workspaceAliases: aliases, allowPathDisclosure: true, readArtifacts: true },
  concurrencyLimit: 1, timeoutPolicy: { requestMs: 900000, cancelMs: 10000 }, enabled: true,
}, 'phase4d-profile');
const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
  const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
  const registered = registry.registerRoleContract(defaultRoleContractConfig(type, {
    project_id: project.id, role_id, permission_scope: { task_ids: tasks.map(item => item.id), workspace_aliases: aliases, read_roots: [workspaceRoot, worktreesRoot], write_roots: type === 'BUILDER' ? [worktreesRoot] : [] },
    execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
    model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: ['fake'], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
    escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 50 },
    context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
  }), `phase4d-role-${role_id}`);
  return [role_id, registered.id];
})) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', string>;

const pythonExecutable = process.env.NIGHT_PYTHON ?? 'D:\\Program Files\\Workbuddy\\resources\\vendor\\python\\python.exe';
const pythonSitePackages = process.env.NIGHT_PYTHONPATH ?? join(manifest.directory, 'runtime', 'site-packages');
const isolationProof = existsSync(manifest.isolationProof) ? JSON.parse(readFileSync(manifest.isolationProof, 'utf8')) as { verified?: boolean; detail?: string } : null;
if (!isolationProof?.verified) throw new Error(`NIGHT_ISOLATION_PROOF_REQUIRED: ${manifest.isolationProof}`);
const config = {
  dbPath, directory: manifest.directory, evidenceRoot, workspaceRoot, projectId: project.id, planId: plan.id, workspaceAlias: 'closure',
  roles, budgets, reviewModeByTask: Object.fromEntries(record.proposal.tasks.map(task => [task.key, 'pass'])),
  worktrees: { repositoryRoot: manifest.repoRoot, root: worktreesRoot, baseCommit, expectedPathsByTask: Object.fromEntries(record.proposal.tasks.map(task => [task.key, [...task.expectedOutputs]])) },
  integration: { root: integrationRoot, branch: integrationBranch, check: { executable: process.execPath, args: ['--test', ...checks.map(check => check.testPath)], timeoutMs: 180000 } },
  formal: { contract, coverage, policy },
  repair: { maxRepairsPerTask: 12, maxRepairsPerRun: 60, maxAttemptsPerTask: 12 },
  planning: { mode: 'APPROVED_PLAN_REUSE', replanFromGeneration: 10 }, maxConcurrentTasks: 1,
  recovery: { enabled: true as const, approvedBy: 'human:phase4f-owner', scope: 'APPROVED_LOCAL_PATCH_RECOVERY' as const, maxRecoveriesPerTask: 4 },
  runtime: { executable: manifest.dsh.executable, entry: manifest.dsh.entry, dshHome: manifest.dsh.dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 },
  freeProvider: { patchPath: join(manifest.dataRoot, 'acp-egress-modelscope.patch.yml'), route: provider.route, model: provider.model, baseUrl: provider.baseUrl, credentialEnv: provider.credentialEnv, approvedBy: 'phase4f-night-owner', expiresAt: '2026-11-20T00:00:00.000Z', freeTierAttestationReference: 'MODELSCOPE_FREE_TIER_USER_APPROVED; single-flight low concurrency' },
  egress: { upstreamOrigin: manifest.egressUpstreamOrigin, protocol: 'openai-completions' as const, budgetPolicy: 'MONITOR_ONLY' as const, limits: { maxProviderRequestsPerPrompt: 64, maxProviderRequestsPerAttempt: 64, maxProviderRequestsPerTask: 256, maxProviderRequestsPerRun: 1024, maxOutputTokensPerRequest: 16384 }, retryMaxAttempts: 0, firstResponseTimeoutMs: 300000, streamIdleTimeoutMs: 180000, totalTimeoutMs: 900000 },
  night: manifest.night, control: { statusPath: join(manifest.dataRoot, 'night-status.json'), lockPath: join(manifest.dataRoot, 'night-host.lock'), reportPath: join(manifest.dataRoot, 'night-report.json') },
  isolation: { confirmed: true, method: 'WINDOWS_SEPARATE_USER_ACCOUNT', detail: `${isolationProof.detail ?? 'CodexSandboxOffline boundary verified'}; proof=${manifest.isolationProof}` },
};
const configPath = join(manifest.dataRoot, 'night-host.json');
writeFileSync(configPath, JSON.stringify(config, null, 2));
const planningOperations = kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.projectId === project.id && operation.attemptId === undefined));
const summary = {
  phase: '4D', projectId: project.id, planId: plan.id, versionId: version.id, configPath, dbPath,
  repoRoot: manifest.repoRoot, integrationRoot, baseCommit, taskKeys: record.proposal.tasks.map(task => task.key),
  milestones: snapshot.milestones.map(milestone => ({ key: milestone.key, taskKeys: milestone.taskKeys })),
  planning: { provider: record.model.provider, model: record.model.model, usage: record.model.usage, usageSource: record.model.usageSource, revisions: record.revisions, warnings: record.review.warnings },
  planningAccounting: { operations: planningOperations.map(operation => ({ id: operation.id, projectId: operation.projectId ?? null, attemptId: operation.attemptId ?? null, status: operation.status, reservationId: operation.reservationId })), ledger: budget.ledger().filter(entry => planningOperations.some(operation => operation.id === entry.operationId)).map(entry => ({ kind: entry.kind, roleId: entry.roleId ?? null, taskId: entry.taskId ?? null, attemptId: entry.attemptId ?? null, actualCost: entry.actualCost })) },
  checks: checks.map(check => ({ checkId: check.checkId, testPath: check.testPath })), proposal: record.proposal,
  python: { executable: pythonExecutable, sitePackages: pythonSitePackages },
  isolationProof,
};
writeFileSync(join(manifest.dataRoot, 'night-setup.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
db.close();
