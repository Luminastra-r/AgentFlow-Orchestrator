import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupAutonomyProject, type B3Setup, type B3TaskSpec } from './phase3b3-setup.js';

const OPAQUE = '["deepseek-official","deepseek-flash"]';
const PEAK = { cacheHit: 6000, cacheMiss: 300000, output: 1200000 };
const OFF_PEAK = { cacheHit: 3000, cacheMiss: 150000, output: 600000 };
export const PHASE4C1_COST_POLICY = {
  policyId: 'phase4c1-five-task-window', providerId: 'provider', modelId: OPAQUE, sourceReference: 'controlled local provider test reference',
  verifiedAt: '2026-11-01T00:00:00.000Z', effectiveFrom: '2026-11-01T00:00:00.000Z', effectiveUntil: '2026-12-01T00:00:00.000Z',
  timezone: 'UTC', peakWindows: [{ weekdays: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }],
  holidayCalendarReference: 'TEST-CALENDAR-EMPTY', holidayDates: [],
  verificationStatus: 'VERIFIED' as const, currency: 'USD', unitsPerCurrency: 1000000, priceUnit: 'PER_MILLION_TOKENS' as const,
  rates: { peak: PEAK, offPeak: OFF_PEAK },
};

export interface Phase4C1Setup {
  readonly setup: B3Setup;
  readonly runtime: { executable: string; entry: string; dshHome: string; profile: 'acp'; permissionMode: 'read-only'; expectedVersion: string; versionProbeMs: number };
  readonly patchPath: string;
}

export async function setupPhase4C1(options: {
  tasks: readonly B3TaskSpec[];
  formal: boolean;
  integration: boolean;
  maxConcurrentTasks: number;
  cost?: boolean;
}): Promise<Phase4C1Setup> {
  const setup = await setupAutonomyProject({
    tasks: options.tasks, formal: options.formal, withIntegration: options.integration,
    ...(options.tasks.some(task => task.key === 'files4') ? { gateTaskKey: 'files4' } : {}),
    builderModel: OPAQUE,
    reviewModeByTask: Object.fromEntries(options.tasks.map(task => [task.key, 'pass'])),
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 10, maxAttemptsPerTask: 2 },
    ...(options.cost ? { cost: { policy: PHASE4C1_COST_POLICY, estimatedInputTokens: 2000, estimatedOutputTokens: 200 } } : {}),
  });
  // The user's repository is never touched; every path below is a fresh temp directory.
  const dshHome = join(setup.directory, 'dsh-home');
  mkdirSync(dshHome);
  const runtime = {
    executable: process.execPath,
    entry: resolve(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000,
  };
  return { setup, runtime, patchPath: join(setup.directory, 'acp-phase4c1.patch.yml') };
}

export interface Phase4C1Run {
  result: Record<string, unknown>;
  configPath: string;
  resultPath: string;
}

export function runPhase4C1Host(project: Phase4C1Setup, options: {
  name: string;
  maxConcurrentTasks: number;
  stopWhen: Record<string, unknown>;
  timeoutMs: number;
  clockStart?: string;
  cost?: boolean;
  sessionProcess?: boolean;
}): Phase4C1Run {
  const { setup, runtime, patchPath } = project;
  const configPath = join(setup.directory, `${options.name}.json`), resultPath = join(setup.directory, `${options.name}-result.json`);
  const keys = setup.tasks.map(task => task.spec.key);
  const config = {
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', profileId: setup.profileId,
    roles: setup.roles, budgets: setup.budgets,
    worktrees: { repositoryRoot: setup.repositoryRoot, root: setup.worktreesRoot, baseCommit: setup.baseCommit, expectedPathsByTask: Object.fromEntries(keys.map(key => [key, [key + '.json']])) },
    integration: setup.integration ? { root: setup.integration.root, branch: setup.integration.branch, check: setup.integration.check } : null, formal: setup.formalConfig, repair: setup.repair,
    maxConcurrentTasks: options.maxConcurrentTasks,
    reviewModeByTask: setup.options.reviewModeByTask ?? {},
    costScheduling: options.cost ? setup.costScheduling : null,
    stopWhen: options.stopWhen, timeoutMs: options.timeoutMs, resultPath,
    ...(options.clockStart ? { clockStart: options.clockStart } : {}),
    runtime, localProvider: { patchPath, maxProviderRequests: 64 },
    ...(options.sessionProcess ? {
      sessionProcess: true,
      egress: {
        upstreamOrigin: 'http://127.0.0.1:1', protocol: 'anthropic-messages' as const, budgetPolicy: 'MONITOR_ONLY' as const,
        limits: { maxProviderRequestsPerPrompt: 64, maxProviderRequestsPerAttempt: 64, maxProviderRequestsPerTask: 64, maxProviderRequestsPerRun: 256, maxOutputTokensPerRequest: 512 },
      },
    } : {}),
    liveAuthorization: {
      authorization_id: `phase4c1-${options.name}`, approved_provider: 'deepseek-official', approved_model: 'deepseek-flash', approved_model_value: OPAQUE,
      mode: 'CONTROLLED_WRITE', allowed_tools: ['read', 'write'],
      allowed_paths: [setup.directory, setup.workspaceRoot, setup.worktreesRoot, ...(setup.integrationRoot ? [setup.integrationRoot] : [])],
      allowed_commands: [], allow_network: false, workspace_alias: 'closure',
      workspace_aliases: ['closure', ...keys.map(key => `wt-${key}`)],
      max_live_calls: 20, max_estimated_units: 100, external_account_limit_reference: 'LOCAL_LOOPBACK_ONLY', approved_by: 'phase4c1-test', expires_at: '2027-12-31T00:00:00.000Z',
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const worker = fileURLToPath(new URL('./phase4c1-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: options.timeoutMs + 30000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(`PHASE4C1_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<string, unknown>;
  return { result, configPath, resultPath };
}
