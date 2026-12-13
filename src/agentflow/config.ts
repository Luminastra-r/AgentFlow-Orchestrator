import { z } from 'zod';
import { ModelSpecSchema, ProductionHostConfigSchema, type ProductionHostConfig } from '../host/config.js';
import { AgentFlowStateSchema, type AgentFlowState } from '../application/setup/bootstrap.js';
import { join } from 'node:path';

/** The only file a user writes by hand. Everything else is generated. */
export const AgentFlowConfigSchema = z.strictObject({
  version: z.literal(1).default(1),
  projectName: z.string().min(1),
  /** Root for the database, evidence, worktrees and integration tree. */
  dataRoot: z.string().min(1),
  repositoryPath: z.string().min(1),
  goal: z.string().trim().min(1),
  requirements: z.array(z.string().min(1)).min(1).max(64),
  writablePaths: z.array(z.string().min(1)).min(1).max(64),
  sourcePaths: z.array(z.string().min(1)).min(1).max(64),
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
  /** How Builder prompts are authorized: a paid endpoint, or a declared free tier. */
  executionChannel: z.enum(['PAID_PROVIDER', 'FREE_PROVIDER_TEST']).default('PAID_PROVIDER'),
  /** Required with FREE_PROVIDER_TEST: where the operator declared that the
   * Builder endpoint is free of charge. Recorded with the live authorization. */
  freeTierAttestation: z.string().min(1).optional(),
  /** Required with PAID_PROVIDER: the external account hard limit the operator is
   * relying on. Paid execution stays fail-closed without it. */
  billingAttestation: z.string().min(1).optional(),
  /** DSH installation. `entry` must be the ACP bin.js inside an installed DSH. */
  dsh: z.strictObject({
    executable: z.string().min(1),
    entry: z.string().min(1),
    dshHome: z.string().min(1),
    permissionMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('read-only'),
    expectedVersion: z.string().min(1).optional(),
  }),
  night: z.strictObject({
    timezone: z.string().min(1).default('Asia/Shanghai'),
    start: z.string().regex(/^\d{2}:\d{2}$/).default('00:00'),
    end: z.string().regex(/^\d{2}:\d{2}$/).default('23:59'),
  }).default({ timezone: 'Asia/Shanghai', start: '00:00', end: '23:59' }),
  mode: z.enum(['LOCAL_TRUSTED', 'ISOLATED']).default('LOCAL_TRUSTED'),
  /** Required acknowledgement for LOCAL_TRUSTED. */
  acceptSharedPrincipalRisk: z.boolean().default(false),
  /** Minimum spacing between Builder provider requests. A DSH tool loop issues
   * many small calls in seconds; free tiers answer that burst with 429
   * `limit_burst_rate`. Zero keeps the provider's own pacing. */
  providerPacingMs: z.number().int().min(0).max(60000).default(0),
  /** Bounded resends of a provider-refused request (429/503). */
  providerRetryMaxAttempts: z.number().int().min(0).max(8).default(6),
  /** Total time a single request may spend waiting out a temporary limit. */
  providerRetryBudgetMs: z.number().int().min(0).max(600000).default(120000),
  limits: z.strictObject({
    maxConcurrentTasks: z.number().int().min(1).max(4).default(1),
    maxProviderRequestsPerTask: z.number().int().min(1).default(256),
    maxProviderRequestsPerRun: z.number().int().min(1).default(1024),
    maxOutputTokensPerRequest: z.number().int().min(1).default(16384),
    budgetPolicy: z.enum(['MONITOR_ONLY', 'LIMIT_ENFORCED']).default('MONITOR_ONLY'),
    /** Safety bound on Builder live calls; keep it far above a normal run. */
    maxLiveCalls: z.number().int().min(1).default(10000),
  }).default({ maxConcurrentTasks: 1, maxProviderRequestsPerTask: 256, maxProviderRequestsPerRun: 1024, maxOutputTokensPerRequest: 16384, budgetPolicy: 'MONITOR_ONLY', maxLiveCalls: 10000 }),
  repair: z.strictObject({
    maxRepairsPerTask: z.number().int().min(1).default(12),
    maxRepairsPerRun: z.number().int().min(1).default(60),
    maxAttemptsPerTask: z.number().int().min(1).default(12),
  }).default({ maxRepairsPerTask: 12, maxRepairsPerRun: 60, maxAttemptsPerTask: 12 }),
});
export type AgentFlowConfig = z.infer<typeof AgentFlowConfigSchema>;

/** Every role that will spend money, with the credential reference it needs.
 * `reviewer` falls back to `planner`, exactly like the Host routing does. */
export function roleModelSpecs(config: AgentFlowConfig): { role: 'planner' | 'reviewer' | 'builder'; spec: AgentFlowConfig['models']['planner'] }[] {
  return [
    { role: 'planner', spec: config.models.planner },
    { role: 'reviewer', spec: config.models.reviewer ?? config.models.planner },
    { role: 'builder', spec: config.models.builder },
  ];
}

/** Credentials are resolved in the process that will call the provider. Missing
 * ones are reported before `plan` writes anything, so a failed preflight cannot
 * leave a half-built project that every later `plan` refuses to reuse. */
export function missingModelCredentials(config: AgentFlowConfig, env: NodeJS.ProcessEnv = process.env) {
  return roleModelSpecs(config)
    .filter(entry => !env[entry.spec.credentialEnv])
    .map(entry => ({ role: entry.role, providerId: entry.spec.providerId, model: entry.spec.model, credentialEnv: entry.spec.credentialEnv }));
}

export interface AgentFlowPaths {
  readonly dbPath: string;
  readonly evidenceRoot: string;
  readonly workspaceRoot: string;
  readonly worktreesRoot: string;
  readonly integrationRoot: string;
  readonly statePath: string;
  readonly statusPath: string;
  readonly lockPath: string;
  readonly reportPath: string;
  readonly patchPath: string;
}

export function pathsFor(config: AgentFlowConfig): AgentFlowPaths {
  const data = config.dataRoot;
  return {
    dbPath: join(data, 'agentflow.db'),
    evidenceRoot: join(data, 'evidence'),
    workspaceRoot: join(data, 'workspace'),
    worktreesRoot: join(data, 'worktrees'),
    integrationRoot: join(data, 'integration'),
    statePath: join(data, 'agentflow.state.json'),
    statusPath: join(data, 'agentflow.status.json'),
    lockPath: join(data, 'agentflow.host.lock'),
    reportPath: join(data, 'agentflow.report.json'),
    patchPath: join(data, 'acp-egress.patch.yml'),
  };
}

/** Merges the hand-written config with the generated state into the Host config.
 * This is the only place the two shapes meet. */
export function toHostConfig(config: AgentFlowConfig, rawState: unknown): ProductionHostConfig {
  const state: AgentFlowState = AgentFlowStateSchema.parse(rawState);
  const paths = pathsFor(config);
  return ProductionHostConfigSchema.parse({
    mode: config.mode,
    acceptSharedPrincipalRisk: config.acceptSharedPrincipalRisk,
    dbPath: paths.dbPath,
    directory: config.dataRoot,
    evidenceRoot: paths.evidenceRoot,
    workspaceRoot: paths.workspaceRoot,
    projectId: state.projectId,
    planId: state.planId,
    workspaceAlias: 'closure',
    roles: state.roles,
    budgets: state.budgets,
    worktrees: {
      repositoryRoot: state.repositoryPath,
      root: state.worktreesRoot,
      baseCommit: state.baseCommit,
      expectedPathsByTask: state.expectedPathsByTask,
    },
    integration: {
      root: state.integrationRoot,
      branch: state.integrationBranch,
      check: { executable: process.execPath, args: ['--test'], timeoutMs: 300000 },
    },
    formal: state.formal,
    repair: config.repair,
    planning: { mode: 'APPROVED_PLAN_REUSE', replanFromGeneration: 10 },
    maxConcurrentTasks: config.limits.maxConcurrentTasks,
    maxLiveCalls: config.limits.maxLiveCalls,
    executionChannel: config.executionChannel,
    ...(config.freeTierAttestation ? { freeTierAttestation: config.freeTierAttestation } : {}),
    ...(config.billingAttestation ? { billingAttestation: config.billingAttestation } : {}),
    runtime: {
      executable: config.dsh.executable,
      entry: config.dsh.entry,
      dshHome: config.dsh.dshHome,
      profile: 'acp',
      permissionMode: config.dsh.permissionMode,
      patchPath: paths.patchPath,
      ...(config.dsh.expectedVersion ? { expectedVersion: config.dsh.expectedVersion } : {}),
      versionProbeMs: 15000,
    },
    models: {
      planner: config.models.planner,
      ...(config.models.reviewer ? { reviewer: config.models.reviewer } : {}),
      builder: config.models.builder,
    },
    egress: {
      budgetPolicy: config.limits.budgetPolicy,
      limits: {
        maxProviderRequestsPerPrompt: 64,
        maxProviderRequestsPerAttempt: 64,
        maxProviderRequestsPerTask: config.limits.maxProviderRequestsPerTask,
        maxProviderRequestsPerRun: config.limits.maxProviderRequestsPerRun,
        maxOutputTokensPerRequest: config.limits.maxOutputTokensPerRequest,
      },
      retryMaxAttempts: config.providerRetryMaxAttempts,
      minRequestIntervalMs: config.providerPacingMs,
      transientRetryBudgetMs: config.providerRetryBudgetMs,
      retryBaseDelayMs: 1000,
      firstResponseTimeoutMs: 300000,
      streamIdleTimeoutMs: 180000,
      totalTimeoutMs: 1800000,
    },
    night: config.night,
    control: { statusPath: paths.statusPath, lockPath: paths.lockPath, reportPath: paths.reportPath },
    approval: { mode: config.mode === 'ISOLATED' ? 'SEALED' : 'LOCAL', requireReceipt: true },
  });
}

/** Config skeleton written by `agentflow init`. Values the user must edit are
 * marked; nothing here requires hand-writing a role, budget or path matrix. */
export function configSkeleton(input: { projectName?: string; repositoryPath?: string } = {}): AgentFlowConfig {
  const repositoryPath = input.repositoryPath ?? process.cwd();
  return {
    version: 1,
    projectName: input.projectName ?? 'my-project',
    dataRoot: join(repositoryPath, '.agentflow'),
    repositoryPath,
    goal: 'Describe the software outcome you want, in one or two sentences.',
    requirements: ['REQ-1: state the first verifiable requirement'],
    writablePaths: ['src'],
    sourcePaths: ['src'],
    checks: [{ testPath: 'tests/acceptance.test.js', requirements: ['REQ-1'], description: 'pinned acceptance suite' }],
    milestoneTitles: ['Core capability', 'Follow-up capability'],
    models: {
      planner: { providerId: 'openai', baseUrl: 'https://api.openai.com/v1', protocol: 'openai-completions', credentialEnv: 'OPENAI_API_KEY', model: 'gpt-4o-mini' },
      builder: { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', protocol: 'openai-completions', credentialEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-chat' },
    },
    dsh: { executable: process.execPath, entry: 'D:\\path\\to\\dsh\\lib\\bin.js', dshHome: 'D:\\path\\to\\dsh-home', permissionMode: 'read-only' },
    night: { timezone: 'Asia/Shanghai', start: '00:00', end: '23:59' },
    mode: 'LOCAL_TRUSTED',
    acceptSharedPrincipalRisk: false,
    providerPacingMs: 0,
    providerRetryMaxAttempts: 6,
    providerRetryBudgetMs: 120000,
    executionChannel: 'PAID_PROVIDER',
    limits: { maxConcurrentTasks: 1, maxProviderRequestsPerTask: 256, maxProviderRequestsPerRun: 1024, maxOutputTokensPerRequest: 16384, budgetPolicy: 'MONITOR_ONLY', maxLiveCalls: 10000 },
    repair: { maxRepairsPerTask: 12, maxRepairsPerRun: 60, maxAttemptsPerTask: 12 },
  };
}
