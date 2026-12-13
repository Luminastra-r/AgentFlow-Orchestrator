import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { openDatabase, migrate, acceptanceMigrations } from './infrastructure/persistence/sqlite/database.js';
import { SqliteUnitOfWork } from './infrastructure/persistence/sqlite/unit-of-work.js';
import { SqliteExecutionStore } from './infrastructure/persistence/sqlite/execution-store.js';
import { runtime } from './infrastructure/runtime.js';
import { Core } from './application/core.js';
import { ExecutionKernel } from './application/execution/kernel.js';
import { EvidenceService } from './application/execution/evidence.js';
import { LocalEvidenceFiles } from './infrastructure/evidence/local-files.js';
import { BudgetService } from './application/execution/budget.js';
import { RuntimeSecurity } from './application/security/runtime-security.js';
import { currentOperatorIdentity } from './application/security/operator-identity.js';
import { recordLocalPlanApproval } from './application/security/local-approval.js';
import { bootstrapProject, toAgentFlowState, AgentFlowStateSchema } from './application/setup/bootstrap.js';
import { AgentFlowConfigSchema, configSkeleton, missingModelCredentials, pathsFor, toHostConfig } from './agentflow/config.js';
import { assessAcceptanceFreshness, type RecordedIntegration } from './agentflow/acceptance-freshness.js';
import { acquireHostLock, assembleProductionHost } from './host/production-host.js';
import { runHostLoop } from './host/runner.js';

/**
 * AgentFlow — one command surface for local, multi-model autonomous development.
 *
 *   agentflow init      write a config skeleton
 *   agentflow plan      call the Planner once and create an approved-candidate plan
 *   agentflow approve   record the operator's one-time approval for that plan hash
 *   agentflow run       start the Host (Builder via DSH, Reviewer via model gateway)
 *   agentflow status    read-only progress
 *   agentflow pause | resume | stop
 *   agentflow report    cost, delivery and task summary
 *
 * Nothing here asks the user to hand-write roles, budgets, worktrees or overlays.
 */
const COMMANDS = ['init', 'plan', 'approve', 'run', 'status', 'pause', 'resume', 'stop', 'report'] as const;
type Command = typeof COMMANDS[number];

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function usage(): never {
  console.error([
    'Usage: agentflow <command> [--config <path>]',
    '',
    '  init      [--config agentflow.config.json] [--repo <path>] [--name <project>] [--force]',
    '  plan      [--config <path>]',
    '  approve   [--config <path>] [--db <path>]',
    '  run       [--config <path>] [--max-run-ms <n>]',
    '  status    [--config <path>] [--db <path>] [--json]',
    '  pause     [--config <path>] [--db <path>]',
    '  resume    [--config <path>] [--db <path>]',
    '  stop      [--config <path>] [--db <path>]',
    '  report    [--config <path>] [--db <path>]',
    '',
    'Environment: each model credential is read from the env var named in the config.',
  ].join('\n'));
  process.exit(2);
}

const command = process.argv[2] as Command | undefined;
if (!command || !COMMANDS.includes(command)) usage();

const configPath = resolve(flag('config') ?? 'agentflow.config.json');

function readConfig() {
  if (!existsSync(configPath)) {
    console.error(`CONFIG_MISSING: ${configPath} - run: agentflow init`);
    process.exit(2);
  }
  return AgentFlowConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')) as unknown);
}

function readState(config: ReturnType<typeof readConfig>) {
  const { statePath } = pathsFor(config);
  if (!existsSync(statePath)) {
    console.error(`STATE_MISSING: ${statePath} - run: agentflow plan`);
    process.exit(2);
  }
  return JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
}

function openStack(dbPath: string, evidenceRoot: string) {
  const db = openDatabase(dbPath, 20000);
  migrate(db, acceptanceMigrations);
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
  const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot));
  const budget = new BudgetService(kernel, evidence);
  return { db, core, kernel, evidence, budget };
}

if (command === 'init') {
  if (existsSync(configPath) && !process.argv.includes('--force')) {
    console.error(`CONFIG_EXISTS: ${configPath} (use --force to overwrite)`);
    process.exit(2);
  }
  const skeleton = configSkeleton({
    ...(flag('repo') ? { repositoryPath: resolve(flag('repo')!) } : {}),
    ...(flag('name') ? { projectName: flag('name')! } : {}),
  });
  writeFileSync(configPath, JSON.stringify(skeleton, null, 2));
  console.log(JSON.stringify({
    wrote: configPath,
    next: [
      'Edit goal, requirements, writablePaths, sourcePaths, checks, models and dsh.',
      'Set each model credential environment variable.',
      'Then run: agentflow plan',
    ],
  }, null, 2));
}
else if (command === 'plan') {
  const config = readConfig();
  // Fail before the first write: a missing credential must not leave a project
  // whose budget/planning commands can never be replayed by the next `plan`.
  const missing = missingModelCredentials(config);
  if (missing.length) {
    console.error(JSON.stringify({
      status: 'REAL_PROVIDER_CREDENTIALS_REQUIRED',
      reason: 'Each role calls a provider from this process, so its credential must be present before any planning state is written.',
      missing,
      requestsSent: 0,
      stateWritten: false,
      next: ['Export the listed variables in the shell that runs agentflow.', 'Then run: agentflow plan'],
    }, null, 2));
    process.exit(2);
  }
  const paths = pathsFor(config);
  // A plan that already exists is not regenerated: the approved PlanVersion stays
  // the single planning fact, so a restart never spends a second Planner call.
  if (existsSync(paths.statePath) && existsSync(paths.dbPath)) {
    const state = AgentFlowStateSchema.safeParse(JSON.parse(readFileSync(paths.statePath, 'utf8')));
    if (state.success) {
      const stack = openStack(paths.dbPath, paths.evidenceRoot);
      try {
        const version = stack.core.getVersion(state.data.planVersionId), plan = stack.core.getPlan(version.planId);
        console.log(JSON.stringify({
          projectId: state.data.projectId, planId: state.data.planId, planVersionId: version.id,
          planHash: version.contentHash, taskKeys: state.data.taskKeys, milestones: state.data.milestones,
          planning: { reused: true, provider: 'NONE', model: 'NONE', revisions: 0, usageSource: 'NONE' },
          statePath: paths.statePath,
          next: plan.activeVersionId === version.id ? 'The approved plan is already active. Run: agentflow run' : 'Run: agentflow approve',
        }, null, 2));
        stack.db.close();
        process.exit(0);
      } catch { stack.db.close(); }
    }
  }
  for (const directory of [config.dataRoot, paths.evidenceRoot, paths.workspaceRoot, paths.worktreesRoot, paths.integrationRoot]) mkdirSync(directory, { recursive: true });
  const { db } = openStack(paths.dbPath, paths.evidenceRoot);
  try {
    const result = await bootstrapProject(db, {
      projectName: config.projectName,
      repositoryPath: config.repositoryPath,
      goal: config.goal,
      requirements: config.requirements,
      writablePaths: config.writablePaths,
      sourcePaths: config.sourcePaths,
      checks: config.checks,
      milestoneTitles: config.milestoneTitles,
      models: config.models,
    }, {
      evidenceRoot: paths.evidenceRoot,
      worktreesRoot: paths.worktreesRoot,
      integrationRoot: paths.integrationRoot,
      plannerMaxOutputTokens: config.limits.maxOutputTokensPerRequest,
    });
    writeFileSync(paths.statePath, JSON.stringify(toAgentFlowState(result, runtime.now()), null, 2));
    console.log(JSON.stringify({
      projectId: result.projectId,
      planId: result.planId,
      planVersionId: result.planVersionId,
      planHash: result.planHash,
      taskKeys: result.taskKeys,
      milestones: result.milestones,
      planning: result.planning,
      statePath: paths.statePath,
      next: 'Review the tasks above, then run: agentflow approve',
    }, null, 2));
  } finally { db.close(); }
}
else if (command === 'approve') {
  const config = readConfig();
  const paths = pathsFor(config);
  const dbPath = flag('db') ?? paths.dbPath;
  const { db, core, kernel } = openStack(dbPath, paths.evidenceRoot);
  try {
    const state = z.strictObject({ planVersionId: z.string().uuid() }).passthrough().parse(readState(config));
    const version = core.getVersion(state.planVersionId);
    const identity = currentOperatorIdentity();
    const plan = core.getPlan(version.planId);
    const recorded = recordLocalPlanApproval(kernel, {
      plan_version_id: version.id, project_id: plan.projectId, plan_hash: version.contentHash,
      operator: identity.account, operator_sid: identity.sid, recorded_at: runtime.now(),
      scope: 'PLAN_APPROVAL', mode: 'LOCAL_TRUSTED',
    });
    if (version.status === 'DRAFT') core.approveVersion(version.id, version.rowVersion, version.contentHash, identity.account, `agentflow-approve/${version.id}`);
    const current = core.getVersion(version.id);
    if (plan.activeVersionId !== version.id) {
      core.activateVersion(version.id, plan.activeVersionId ?? null, `agentflow-activate/${version.id}`);
      core.refreshReadiness(version.id, `agentflow-ready/${version.id}`);
    }
    console.log(JSON.stringify({
      approved: true, fresh: recorded.fresh,
      planVersionId: version.id, planHash: version.contentHash,
      operator: identity.account, operatorSid: identity.sid,
      versionStatus: current.status, active: core.getPlan(version.planId).activeVersionId === version.id,
      next: 'Run: agentflow run',
    }, null, 2));
  } finally { db.close(); }
}
else if (command === 'run') {
  const config = readConfig();
  const hostConfig = toHostConfig(config, readState(config));
  const pid = acquireHostLock(hostConfig.control.lockPath);
  const { db: gateDb } = openStack(hostConfig.dbPath, hostConfig.evidenceRoot);
  gateDb.close();
  try {
    const assembly = await assembleProductionHost(hostConfig, { runtime });
    console.log(JSON.stringify({
      event: 'HOST_ASSEMBLED', pid, mode: hostConfig.mode, planVersionId: assembly.planVersionId,
      models: assembly.models.map(entry => ({ role: entry.role, provider: entry.spec.providerId, model: entry.spec.model })),
      dshVersion: assembly.dshVersion, approval: assembly.approval, boundary: assembly.boundary.ok ? 'VERIFIED' : (assembly.boundary as { reason?: string }).reason ?? 'NOT_REQUIRED',
    }, null, 2));
    const result = await runHostLoop({
      host: assembly.host, core: assembly.core, kernel: assembly.kernel, budget: assembly.budget,
      store: assembly.store, security: assembly.host.security,
      projectId: hostConfig.projectId, planVersionId: assembly.planVersionId,
      night: hostConfig.night, control: hostConfig.control, dbPath: hostConfig.dbPath, pid,
      ...(flag('max-run-ms') ? { maxRunMs: Number(flag('max-run-ms')) } : {}),
      ...(hostConfig.maxRunMs !== undefined ? { maxRunMs: hostConfig.maxRunMs } : {}),
      statusExtra: () => ({
        mode: hostConfig.mode,
        models: assembly.models.map(entry => ({ role: entry.role, provider: entry.spec.providerId, model: entry.spec.model })),
        ...assembly.workerState(), dshVersion: assembly.dshVersion, approval: assembly.approval,
      }),
      reportExtra: () => ({
        mode: hostConfig.mode,
        models: assembly.models.map(entry => ({ role: entry.role, provider: entry.spec.providerId, model: entry.spec.model })),
        dshVersion: assembly.dshVersion,
      }),
      onStopped: async (state, reason) => {
        assembly.host.security.requestHostControl(hostConfig.projectId, 'STOPPED', `agentflow:${pid}`, reason ?? state);
      },
    });
    await assembly.shutdown();
    try { const { unlinkSync } = await import('node:fs'); if (existsSync(hostConfig.control.lockPath)) unlinkSync(hostConfig.control.lockPath); } catch { /* stale lock is reclaimable */ }
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 500) : 'HOST_ERROR';
    try { writeFileSync(hostConfig.control.statusPath, JSON.stringify({ state: 'BLOCKED_HUMAN_ACTION', reason: message, pid, at: runtime.now() }, null, 2)); } catch { /* best effort */ }
    try { const { unlinkSync } = await import('node:fs'); if (existsSync(hostConfig.control.lockPath)) unlinkSync(hostConfig.control.lockPath); } catch { /* best effort */ }
    console.error(`HOST_START_FAILED:${message}`);
    process.exit(2);
  }
}
else {
  // Read-only / control commands share one database view.
  const config = readConfig();
  const dbPath = flag('db') ?? pathsFor(config).dbPath;
  const db = openDatabase(dbPath, 5000);
  try {
    const security = new RuntimeSecurity(db);
    const state = (() => { try { return readState(config) as { projectId?: string; planVersionId?: string }; } catch { return {} as { projectId?: string; planVersionId?: string }; } })();
    const projectId = flag('project') ?? state.projectId;
    if (!projectId) { console.error('PROJECT_MISSING: run agentflow plan first or pass --project'); process.exit(2); }

    if (command === 'pause' || command === 'resume' || command === 'stop') {
      const identity = currentOperatorIdentity();
      const action = command === 'pause' ? 'PAUSE_REQUESTED' : command === 'resume' ? 'RESUMED' : 'STOP_REQUESTED';
      security.requestHostControl(projectId, action, identity.account, `agentflow ${command}`);
      console.log(JSON.stringify({ projectId, action, operator: identity.account, control: security.hostControl(projectId) }, null, 2));
    }
    else if (command === 'status') {
      const tasks = db.prepare("SELECT json_extract(data,'$.status') AS status, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY status").all(projectId) as { status: string; n: number }[];
      const sessions = db.prepare("SELECT json_extract(data,'$.status') AS status, COUNT(*) AS n FROM agent_sessions WHERE json_extract(data,'$.projectId') = ? GROUP BY status").all(projectId) as { status: string; n: number }[];
      const operations = db.prepare("SELECT json_extract(data,'$.status') AS status, COUNT(*) AS n FROM external_operations GROUP BY status").all() as { status: string; n: number }[];
      const lease = db.prepare('SELECT host_instance_id, generation, expires_at FROM host_leases WHERE project_id = ?').get(projectId) ?? null;
      const statusPath = pathsFor(config).statusPath;
      const statusFile = existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, 'utf8')) as Record<string, unknown> : null;
      const reportPath = pathsFor(config).reportPath;
      const recordedReport = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown> : null;
      const acceptance = assessAcceptanceFreshness({
        state: (statusFile?.state as string | undefined) ?? (recordedReport?.state as string | undefined) ?? null,
        integration: (statusFile?.integration as RecordedIntegration | undefined) ?? (recordedReport?.integration as RecordedIntegration | undefined) ?? null,
      });
      const payload = {
        projectId, planVersionId: state.planVersionId ?? null,
        hostControl: security.hostControl(projectId) ?? null, hostLease: lease,
        tasks: Object.fromEntries(tasks.map(row => [row.status, row.n])),
        sessions: Object.fromEntries(sessions.map(row => [row.status, row.n])),
        operations: Object.fromEntries(operations.map(row => [row.status, row.n])),
        unknownOperations: operations.filter(row => ['UNKNOWN', 'MANUAL_REVIEW', 'RECONCILING'].includes(row.status)).reduce((sum, row) => sum + row.n, 0),
        acceptance,
        hostStatus: statusFile,
      };
      if (process.argv.includes('--json')) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`project        ${projectId}`);
        console.log(`control        ${(payload.hostControl as { action?: string } | null)?.action ?? 'NONE'}`);
        console.log(`lease          ${lease ? `${(lease as { host_instance_id: string }).host_instance_id} gen=${(lease as { generation: number }).generation}` : 'none'}`);
        console.log(`tasks          ${JSON.stringify(payload.tasks)}`);
        console.log(`sessions       ${JSON.stringify(payload.sessions)}`);
        console.log(`operations     ${JSON.stringify(payload.operations)} unknown=${payload.unknownOperations}`);
        const recorded = String((statusFile as { state?: string } | null)?.state ?? 'not running');
        const current = acceptance.currentState ?? recorded;
        console.log(`host state     ${current}${current === recorded ? '' : ` (recorded ${recorded}; acceptance snapshot is not current)`}`);
        if (acceptance.freshness === 'STALE' || acceptance.freshness === 'UNKNOWN')
          console.log(`acceptance     ${acceptance.freshness}: ${acceptance.reasons.join(' | ')}`);
      }
    }
    else if (command === 'report') {
      const reportPath = pathsFor(config).reportPath;
      const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown> : null;
    const ledger = db.prepare(`SELECT json_extract(data,'$.roleId') AS role, SUM(COALESCE(json_extract(data,'$.inputTokens'),0)) AS inputTokens,
        SUM(COALESCE(json_extract(data,'$.outputTokens'),0)) AS outputTokens, COUNT(*) AS entries
        FROM budget_ledger_entries WHERE json_extract(data,'$.kind')='SETTLE' GROUP BY role`).all() as { role: string | null; inputTokens: number; outputTokens: number; entries: number }[];
      const tasks = db.prepare("SELECT json_extract(data,'$.status') AS status, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY status").all(projectId) as { status: string; n: number }[];
      const acceptance = assessAcceptanceFreshness({
        state: report?.state as string | undefined,
        integration: report?.integration as RecordedIntegration | undefined,
      });
      if (acceptance.freshness === 'STALE' || acceptance.freshness === 'UNKNOWN')
        console.error(`WARNING: recorded ${acceptance.recordedState} is ${acceptance.freshness}: ${acceptance.reasons.join(' | ')}`);
      console.log(JSON.stringify({
        projectId,
        tasks: Object.fromEntries(tasks.map(row => [row.status, row.n])),
        usageByRole: ledger.map(row => ({ role: row.role ?? 'UNATTRIBUTED', inputTokens: row.inputTokens, outputTokens: row.outputTokens, entries: row.entries })),
        acceptance,
        hostReport: report,
        reportPath,
      }, null, 2));
    }
  } finally { db.close(); }
}
