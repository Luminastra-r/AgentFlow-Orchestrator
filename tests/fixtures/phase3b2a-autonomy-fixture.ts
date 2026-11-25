import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { listenOnSafePort } from '../../src/infrastructure/adapters/safe-listen.js';
import { executionFixture, planSnapshot } from './execution-helpers.js';
import { AgentRegistry, AgentOrchestrator, SqliteAgentStore, LocalWorkspaces, DeepSeekHarnessAdapter, StdioJsonRpcPeer, ModelRegistry, HttpModelProvider, defaultRoleContractConfig, composeRuntimeHost, AgentWorkspaceWriterFence, type RuntimeHost } from '../../src/index.js';
import { migrate, acceptanceMigrations } from '../../src/infrastructure/persistence/sqlite/database.js';

export interface AutonomyTaskSpec { readonly key: string; readonly deps?: readonly string[]; readonly costPolicy?: 'IMMEDIATE' | 'DISCOUNT_PREFERRED' | 'DISCOUNT_REQUIRED'; readonly costDeadlineAt?: string }
export interface AutonomyParallelOptions {
  readonly maxConcurrentTasks?: number;
  readonly peerDelayMs?: number;
  readonly modesByTask?: Readonly<Record<string, string>>;
  readonly maxTokensPrompts?: number;
  readonly artifactNameByTask?: Readonly<Record<string, string>>;
  readonly gateTaskKey?: string;
  readonly expectedPathsByTask?: Readonly<Record<string, readonly string[]>>;
}
export interface AutonomyOptions {
  readonly tasks: readonly AutonomyTaskSpec[];
  readonly formal?: boolean;
  readonly mode?: string;
  readonly reviewRequestChangesPerTask?: boolean;
  readonly reviewModeByTask?: Readonly<Record<string, 'always_changes' | 'pass' | 'changes_once'>>;
  readonly reviewTrustMode?: 'TEST_ONLY' | 'PRODUCTION';
  readonly maxTokensPrompts?: number;
  readonly minimumModelInvocations?: number;
  readonly repair?: { readonly maxRepairsPerTask?: number; readonly maxRepairsPerRun?: number; readonly maxAttemptsPerTask?: number; readonly perTask?: Readonly<Record<string, number>> };
  readonly progress?: { readonly maxRepeatedFailureSignatures?: number; readonly maxRepeatedToolFailures?: number };
  readonly checksByKey?: Readonly<Record<string, readonly string[]>>;
  readonly parallel?: AutonomyParallelOptions;
  readonly clockStart?: string;
  readonly modelModesByRole?: Readonly<Record<string, 'lost'>>;
  readonly costScheduling?: {
    readonly policy: Omit<import('../../src/index.js').PriceWindowPolicyInput, 'pricingSnapshotId'>;
    readonly sourceRates?: { readonly cacheHit: number; readonly cacheMiss: number; readonly output: number };
    readonly defaultStrategy?: 'IMMEDIATE' | 'DISCOUNT_PREFERRED' | 'DISCOUNT_REQUIRED';
    readonly urgentTaskKeys?: readonly string[];
    readonly urgentAuthorizationReference?: string | null;
    readonly modelProfileId?: string | null;
    readonly estimatedInputTokens?: number;
    readonly estimatedOutputTokens?: number;
    readonly reviewIntervalMs?: number;
  };
}
function git(repository: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
}
/** Approved plan + Fake ACP peer + Fake model host wired to the real runtime services.
 * The test only calls `start()` once; every Task transition and invocation is durable. */
export async function autonomyFixture(t: TestContext, options: AutonomyOptions) {
  let host: RuntimeHost | undefined; t.after(async () => { await host?.shutdown(); });
  const f = executionFixture(t, { limit: 10000000 }), root = join(f.directory, 'autonomy-workspace'); mkdirSync(root);
  if (options.clockStart) f.clock.set(options.clockStart);
  const keys = options.tasks.map(task => task.key);
  // A real temporary Git repository is the only source of Worktrees. The user's
  // project repository is never initialized, cleaned or reset by these tests.
  let repositoryRoot: string | undefined, worktreesRoot: string | undefined, integrationRoot: string | undefined, baseCommit: string | undefined;
  if (options.parallel) {
    repositoryRoot = join(f.directory, 'git-repo'); mkdirSync(repositoryRoot);
    git(repositoryRoot, ['init', '-b', 'main']);
    writeFileSync(join(repositoryRoot, 'README.md'), '# Temporary controlled repository\n');
    git(repositoryRoot, ['add', 'README.md']);
    git(repositoryRoot, ['-c', 'user.name=AgentFlow', '-c', 'user.email=agentflow@localhost', 'commit', '--no-gpg-sign', '-m', 'initial']);
    baseCommit = git(repositoryRoot, ['rev-parse', 'HEAD']);
    worktreesRoot = join(f.directory, 'parallel-worktrees'); mkdirSync(worktreesRoot);
    integrationRoot = join(worktreesRoot, 'integration');
    git(repositoryRoot, ['worktree', 'add', '-b', 'agentflow-integration/main', integrationRoot, baseCommit]);
  }
  const contract = {
    projectId: f.project.id, version: 1, originalGoalReference: 'request', goalStatement: 'autonomous artifact delivery', inScope: ['artifact'], outOfScope: [],
    requiredDeliverables: options.formal ? ['output'] : ['artifact'], milestoneRequirements: options.formal ? ['MODEL', 'FEATURE', 'DELIVERY'] : ['M'],
    integrationRequirements: ['run'], finalAcceptanceCriteria: ['works'], requiredToolCapabilities: [], workflowPolicyReference: 'w', workspacePolicyReference: 'ws', budgetPolicyReference: 'b', securityPolicyReference: 's',
    humanFinalApprovalRequired: true, supersedesReference: null,
  };
  const executionContract = { expectedOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION', 'AGENT_CANCEL'] as string[], requiredOperationTypes: ['AGENT_DISPATCH', 'MODEL_INVOCATION'], minimumSuccessfulOperations: { AGENT_DISPATCH: 2, MODEL_INVOCATION: options.minimumModelInvocations ?? 5 }, maximumOperationCount: 20, requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', 'REVIEW_REPORT', 'AGENT_EXECUTION_LOG'], expectedOutputCount: 1, completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true }, inputManifest: f.task.spec.executionContract!.inputManifest! };
  const snapshot: { requirements: string[]; tasks: { key: string; title: string; requirementIds: string[]; expectedOutputs: string[]; requiredChecks: string[]; reviewerRequired: boolean; executionContract: unknown; integrationGate?: string; costPolicy?: string; costDeadlineAt?: string }[]; dependencies: { predecessor: string; successor: string; kind: 'task_completed' }[]; milestones: { key: string; title: string; criteria: string[]; taskKeys: string[] }[] } = Object.assign(planSnapshot(executionContract), { milestones: [] });
  snapshot.tasks[0]!.reviewerRequired = true; snapshot.tasks[0]!.requiredChecks = [...(options.checksByKey?.[keys[0]!] ?? ['artifact-test'])];
  if (options.parallel) snapshot.tasks[0]!.expectedOutputs = [keys[0] + '.json'];
  for (const key of keys.slice(1)) snapshot.tasks.push({ ...snapshot.tasks[0]!, key, title: `Artifact ${key}`, expectedOutputs: options.parallel ? [key + '.json'] : [...snapshot.tasks[0]!.expectedOutputs], requiredChecks: [...(options.checksByKey?.[key] ?? ['artifact-test'])] });
  for (const task of options.tasks) {
    for (const predecessor of task.deps ?? []) snapshot.dependencies.push({ predecessor, successor: task.key, kind: 'task_completed' });
    const spec = snapshot.tasks.find(item => item.key === task.key);
    if (spec && task.costPolicy) spec.costPolicy = task.costPolicy;
    if (spec && task.costDeadlineAt) spec.costDeadlineAt = task.costDeadlineAt;
  }
  if (options.parallel?.gateTaskKey) {
    const gated = snapshot.tasks.find(task => task.key === options.parallel!.gateTaskKey);
    if (gated) gated.integrationGate = 'integration';
  }
  let coverage: unknown = null, policy: unknown = null;
  if (options.formal) {
    const rule = { taskKeys: keys, artifacts: keys.map(taskKey => ({ taskKey, snapshotPath: taskKey + '.json' })), checks: keys.map(taskKey => ({ taskKey, checkId: 'artifact-test' })) };
    coverage = { projectId: f.project.id, criteria: [{ criterion: 'run', ...rule }, { criterion: 'works', ...rule }] };
    snapshot.milestones.push({ key: 'MODEL', title: 'Model', criteria: ['model verified'], taskKeys: ['files', 'files2'] }, { key: 'FEATURE', title: 'Feature', criteria: ['CLI verified'], taskKeys: ['files3', 'files4'] }, { key: 'DELIVERY', title: 'Delivery', criteria: ['delivery verified'], taskKeys: ['files5'] });
    policy = { projectId: f.project.id, integrationChecks: [{ id: 'json-artifacts-v1', criterion: 'run' }, { id: 'mini-cli-v1', criterion: 'works' }], deliverables: [{ name: 'output', paths: keys.map(key => key + '.json') }], milestones: [{ key: 'MODEL', taskKeys: ['files', 'files2'], criteria: [{ criterion: 'model verified', coverageCriteria: ['run'] }] }, { key: 'FEATURE', taskKeys: ['files3', 'files4'], criteria: [{ criterion: 'CLI verified', coverageCriteria: ['works'] }] }, { key: 'DELIVERY', taskKeys: ['files5'], criteria: [{ criterion: 'delivery verified', coverageCriteria: ['works'] }] }] };
    snapshot.requirements.push('delivery-contract-sha256:' + f.kernel.runtime.hash(contract), 'delivery-coverage-sha256:' + f.kernel.runtime.hash(coverage), 'delivery-formal-policy-sha256:' + f.kernel.runtime.hash(policy));
  }
  const version = f.core.createVersion(f.plan.id, f.version.id, snapshot as never, 'autonomy-version');
  f.core.approveVersion(version.id, 1, version.contentHash, 'owner', 'autonomy-approval');
  f.core.activateVersion(version.id, f.version.id, 'autonomy-activate');
  f.core.refreshReadiness(version.id, 'autonomy-ready');
  const tasks = f.core.tasks(version.id);
  const peer = new StdioJsonRpcPeer({ executable: process.execPath, args: [fileURLToPath(new URL('./phase3b1-final-peer.js', import.meta.url)), JSON.stringify({ roleContext: true, writeContextFile: !options.parallel, noClose: false, delayMs: options.parallel?.peerDelayMs ?? 20, mode: options.mode ?? 'normal', modesByTask: options.parallel?.modesByTask ?? {}, artifactNameByTask: options.parallel?.artifactNameByTask ?? {}, maxTokensPrompts: options.maxTokensPrompts, stateFile: join(f.directory, 'autonomy-sessions.json') })], cwd: f.directory });
  const adapter = new DeepSeekHarnessAdapter(peer, f.clock, 2000), store = new SqliteAgentStore(f.db), registry = new AgentRegistry(store, f.clock);
  await registry.registerAdapter(adapter); t.after(() => adapter.dispose());
  const aliases = options.parallel ? ['files', 'files2', 'files3', 'files4', 'files5'].map(key => `wt-${key}`) : [];
  const profile = registry.registerProfile({ agentId: 'builder', agentName: 'Autonomous Fake Builder', adapterType: adapter.id, contractVersion: '1', runtimeProfile: 'autonomy', defaultModel: 'fake/model', agentPreset: null, requiredCapabilities: ['session_creation', 'task_submission'], permissionScope: { projectIds: [f.project.id], workspaceAliases: ['closure', ...aliases], allowPathDisclosure: true, readArtifacts: true }, concurrencyLimit: 4, timeoutPolicy: { requestMs: 2000, cancelMs: 100 }, enabled: true }, 'autonomy-profile');
  const workspaces = new LocalWorkspaces(); workspaces.register('closure', root, [f.project.id]);
  const agents = new AgentOrchestrator(store, registry, f.kernel, f.evidence, f.attempts, f.budget, f.gate, workspaces, { isolate: async () => ({ confirmed: false, method: 'NONE', detail: 'No real OS claim' }) });
  t.after(() => agents.dispose());
  const reviews = new Map<string, number>();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
    const system = JSON.parse(body.messages[0].content), role = system.role_instructions.role_id as string;
    if (options.modelModesByRole?.[role] === 'lost') { req.socket.destroy(); return; }
    const taskId = String(system.approved_task_constraints?.task_id ?? 'unknown');
    const data = JSON.parse(body.messages[1].content).data_only as { source_type: string; content?: { evidence?: { evidenceType?: string; id?: string }; content?: { parent_result_set_id?: string | null; snapshot_digest?: string } } }[];
    const sets = data.filter(item => item.source_type === 'EVIDENCE' && item.content?.evidence?.evidenceType === 'ROLE_RESULT_SET');
    const count = (reviews.get(taskId) ?? 0) + 1; reviews.set(taskId, count);
    const taskKey = tasks.find(task => task.id === taskId)?.spec.key ?? '';
    const reviewMode = options.reviewModeByTask?.[taskKey] ?? (options.reviewRequestChangesPerTask === false ? 'pass' : 'changes_once');
    const requestChanges = reviewMode === 'always_changes' || (reviewMode === 'changes_once' && count === 1);
    const setInfos = sets.map(item => ({ item, id: item.content?.evidence?.id, parent: item.content?.content?.parent_result_set_id ?? null }));
    const byId = new Map(setInfos.filter(info => !!info.id).map(info => [info.id!, info]));
    const depth = (info: typeof setInfos[number]): number => {
      let current = info, value = 0, guard = 0;
      while (current.parent && byId.has(current.parent) && guard++ < 16) { current = byId.get(current.parent)!; value++; }
      return value;
    };
    // The newest result set is the deepest repair chain in the supplied context.
    const set = setInfos.length ? setInfos.reduce((best, info) => depth(info) >= depth(best) ? info : best, setInfos[0]!)?.item : undefined;
    const text = role === 'reviewer'
      ? JSON.stringify({ verdict: requestChanges ? 'REQUEST_CHANGES' : 'PASS', findings: requestChanges ? ['Repair required'] : [], result_set_id: set?.content?.evidence?.id, snapshot_digest: set?.content?.content?.snapshot_digest })
      : JSON.stringify({ advice: 'Within approved task only' });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: `call-${reviews.size}-${Math.random()}`, model: 'fake/model', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 0 } } }));
  });
  await listenOnSafePort(server);
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); if (!address || typeof address === 'string') throw Error('No port');
  const models = new ModelRegistry([{ model_profile_id: 'fake', provider_id: 'provider', display_name: 'Fake', model_alias: 'fake', provider_model_id: 'fake/model', api_protocol: 'chat-completions', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, pricing_profile_id: 'autonomy-price', enabled: true, quality_rank: 0, timeout_policy: { max_ms: 3000 }, retry_policy: { max_attempts: 1 } }], (['pm', 'planner', 'builder', 'reviewer'] as const).map(role_id => ({ role_id, model_profile_id: 'fake', policy: 'FIXED_MODEL' as const, fallback: { allowed: false, profiles: [], requires_confirmation: false, reduced_confidence: false } })));
  const provider = new HttpModelProvider({ id: 'provider', kind: 'compatible', protocol: 'chat-completions', base_url: `http://127.0.0.1:${address.port}/v1`, secret_ref: 'fake', capabilities: { streaming: false, streaming_usage: false, json_object: true, reasoning: false }, allow_loopback_http: true }, () => 'fake');
  const policyRates = options.costScheduling?.policy.rates.peak, sourceRates = options.costScheduling?.sourceRates ?? policyRates;
  const pricing = options.costScheduling
    ? { inputPrice: sourceRates!.cacheMiss, outputPrice: sourceRates!.output, cachedInputPrice: sourceRates!.cacheHit, tokensPerPriceUnit: 1000000, effectiveAt: new Date(Date.parse(f.clock.now()) - 30 * 86400000).toISOString(), effectiveTo: new Date(Date.parse(f.clock.now()) + 30 * 86400000).toISOString(), verification: 'VERIFIED' as const, pricingSource: 'VERIFIED_TEST_REFERENCE' }
    : { inputPrice: 1, outputPrice: 1, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: f.clock.now() };
  const sourceSnapshot = f.budget.createPricing({ provider: 'provider', modelId: 'fake/model', currency: 'USD', unitsPerCurrency: 1000000, ...pricing, pricingVersion: 'autonomy-price' }, 'autonomy-price');
  const { sourceRates: _sourceRates, ...costOptions } = options.costScheduling ?? { policy: null as never };
  const costScheduling = options.costScheduling ? {
    enabled: true,
    ...costOptions,
    urgentTaskKeys: [...(costOptions.urgentTaskKeys ?? [])],
    policy: { ...costOptions.policy!, pricingSnapshotId: sourceSnapshot.id },
  } : undefined;
  void _sourceRates;
  migrate(f.db, acceptanceMigrations);
  agents.bindWorkspaceFence(new AgentWorkspaceWriterFence(f.db));
  const readRoots = options.parallel ? [root, worktreesRoot!] : [root], writeRoots = options.parallel ? [worktreesRoot!] : [root];
  const roles = Object.fromEntries((['PROJECT_MANAGER', 'PLANNER', 'BUILDER', 'REVIEWER'] as const).map(type => {
    const role_id = { PROJECT_MANAGER: 'pm', PLANNER: 'planner', BUILDER: 'builder', REVIEWER: 'reviewer' }[type];
    return [role_id, registry.registerRoleContract(defaultRoleContractConfig(type, {
      project_id: f.project.id, role_id, permission_scope: { task_ids: tasks.map(task => task.id), workspace_aliases: ['closure', ...aliases], read_roots: readRoots, write_roots: type === 'BUILDER' ? writeRoots : [] },
      execution_backend: { kind: type === 'BUILDER' ? 'AGENT_ADAPTER' : 'MODEL_GATEWAY', agent_profile_id: type === 'BUILDER' ? profile.id : null },
      model_routing_policy: { policy: 'FIXED_MODEL', allowed_profile_ids: ['fake'], requires_escalation_reason: type === 'PLANNER' || type === 'REVIEWER' },
      escalation_policy: { allowed_reasons: ['HUMAN_REQUEST', 'COMPLEX_INCIDENT'], max_requests: 20 },
      context_policy: { required_types: [], optional_types: ['INCIDENT', 'EVIDENCE', 'ATTEMPT'], max_tokens: 200000, sensitivity_ceiling: 'PROJECT' },
    }), `autonomy-role-${role_id}`)] as const;
  })) as Record<string, ReturnType<typeof registry.roleContract>>;
  const budgets = Object.fromEntries((['pm', 'planner', 'builder', 'reviewer'] as const).map(role => [role, f.budget.createAccount({ projectId: f.project.id, scope: 'ROLE', scopeId: role, parentId: f.account.id, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: 10000000, reservationLimit: 10000000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, `autonomy-budget-${role}`)])) as unknown as Record<'pm' | 'planner' | 'builder' | 'reviewer', { id: string }>;
  host = composeRuntimeHost({
    ...(options.formal ? { fakeAcceptance: { workspaceRoot: integrationRoot ?? root } } : {}),
    db: f.db, projectId: f.project.id, runtimeProfileId: 'autonomy-host', runtime: f.clock, evidenceRoot: join(f.directory, 'evidence'), authorizedRoots: [f.directory],
    modelRegistry: models, providers: [provider], scope: 'FAKE_HOST', mode: 'AGENT_EXECUTION',
    adopt: { core: f.core, kernel: f.kernel, evidence: f.evidence, attempts: f.attempts, budget: f.budget, executionGate: f.gate, agentRegistry: registry, agentOrchestrator: agents },
    agentRuntime: { adapter, acpClient: peer, workspaces, isolation: { isolate: async () => ({ confirmed: false, method: 'NONE', detail: 'No real OS proof' }) } },
    autoContinuation: {
      projectId: f.project.id, planId: f.plan.id, workspaceAlias: 'closure',
      roles: { pm: { contractId: roles.pm!.id, budgetAccountId: budgets.pm.id }, planner: { contractId: roles.planner!.id, budgetAccountId: budgets.planner.id }, builder: { contractId: roles.builder!.id, budgetAccountId: budgets.builder.id }, reviewer: { contractId: roles.reviewer!.id, budgetAccountId: budgets.reviewer.id } },
      scanMs: 50,
      ...(options.reviewTrustMode ? { reviewTrustMode: options.reviewTrustMode } : {}),
      ...(options.repair ? { repair: options.repair } : {}),
      ...(options.progress ? { progress: options.progress } : {}),
      ...(costScheduling ? { costScheduling } : {}),
      ...(options.parallel ? {
        maxConcurrentTasks: options.parallel.maxConcurrentTasks ?? 2,
        worktrees: {
          repositoryRoot: repositoryRoot!, root: worktreesRoot!, baseCommit: baseCommit!,
          expectedPathsByTask: Object.fromEntries(keys.map(key => [key, [...(options.parallel!.expectedPathsByTask?.[key] ?? [key + '.json'])]])) as Record<string, string[]>,
        },
        integration: {
          root: integrationRoot!, branch: 'agentflow-integration/main',
          check: { executable: process.execPath, args: ['-e', INTEGRATION_CHECK_SCRIPT], timeoutMs: 5000 },
          ...(options.formal ? { formal: { contract, coverage: coverage as never, policy: policy as never } } : {}),
        },
      } : {}),
    },
  });
  const base = { context_type: 'PROJECT' as const, project_id: f.project.id, plan_version_id: null, task_id: null, attempt_id: null, execution_generation: null, source_version: '1', sensitivity_level: 'PROJECT' as const, expires_at: null };
  for (const source_type of ['USER_REQUIREMENT', 'SECURITY_POLICY'] as const) host.contextSources.publishApproved({ ...base, source_type, source_reference: { table: 'AUTHORED', id: source_type }, authored_content: { text: source_type } }, source_type);
  const continuation = host.autoContinuation;
  if (!continuation) throw Error('Auto continuation was not composed');
  const waitIdle = async (predicate: () => boolean, timeoutMs = 120000) => {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw Error(`Timed out: ${JSON.stringify(continuation.status())}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  return { ...f, root, host, repositoryRoot, worktreesRoot, integrationRoot, baseCommit, plan: f.plan, version, tasks, contract, coverage, policy, roles, profile, agents, registry, budgets, continuation, engine: host.components.eventEngine!, start: () => continuation.start(), stop: () => continuation.stop(), status: () => continuation.status(), waitIdle };
}
const INTEGRATION_CHECK_SCRIPT = "const fs=require('node:fs'),vm=require('node:vm');let n=0;for(const f of fs.readdirSync('.')){if(!f.endsWith('.json'))continue;const x=JSON.parse(fs.readFileSync(f,'utf8'));if(!x.inputId||!x.inputHash)process.exit(1);if(x.name&&x.source&&/\\.(c?js)$/.test(x.name))new vm.Script(x.source,{filename:x.name});n++}if(n<1)process.exit(2);";
