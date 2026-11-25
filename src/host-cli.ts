import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runtime } from './infrastructure/runtime.js';
import { ProductionHostConfigSchema, type ProductionHostConfig } from './host/config.js';
import { acquireHostLock, assembleProductionHost, readPlanRejection } from './host/production-host.js';
import { inNightWindow, nextWindowStart, runHostLoop } from './host/runner.js';
import { openDatabase, migrate, acceptanceMigrations } from './infrastructure/persistence/sqlite/database.js';
import { RuntimeSecurity } from './application/security/runtime-security.js';
import { currentOperatorIdentity } from './application/security/operator-identity.js';

/**
 * Production Host entry point.
 *
 * `start` is the only command that runs work. `verify`/`status` are read-only and
 * never start a Worker, a provider request or a Driver.
 *
 *   node dist/src/host-cli.js verify <config.json>
 *   node dist/src/host-cli.js start  <config.json>
 *   node dist/src/host-cli.js status <config.json>
 */
function usage(): never {
  console.error('Usage: host-cli <verify|start|status> <config.json>');
  process.exit(2);
}

const command = process.argv[2], configPath = process.argv[3];
if (!command || !configPath) usage();
if (!existsSync(configPath)) {
  console.error(`HOST_CONFIG_MISSING: ${configPath}`);
  process.exit(2);
}
const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
const config = ProductionHostConfigSchema.parse(raw);

/** The approval artefact the configured mode actually requires. */
function activeApprovalState(config: ProductionHostConfig, status: Record<string, unknown>): 'PRESENT' | 'MISSING' {
  return config.approval.mode === 'SEALED'
    ? (status.approvalReceipt as 'PRESENT' | 'MISSING')
    : (status.localApproval as 'PRESENT' | 'MISSING');
}

function readOnlyStatus(): Record<string, unknown> {
  const db = openDatabase(config.dbPath, 20000);
  try {
    migrate(db, acceptanceMigrations);
    const security = new RuntimeSecurity(db);
    const planRow = db.prepare('SELECT active_version_id, data FROM plans WHERE id = ?').get(config.planId) as { active_version_id: string | null; data: string } | undefined;
    const activeVersionId = planRow?.active_version_id ?? null;
    const versionRow = activeVersionId ? db.prepare('SELECT data FROM plan_versions WHERE id = ?').get(activeVersionId) as { data: string } | undefined : undefined;
    const contentHash = versionRow ? (JSON.parse(versionRow.data) as { contentHash: string }).contentHash : null;
    const lease = db.prepare('SELECT project_id, host_instance_id, owner, generation, expires_at, heartbeat_at FROM host_leases WHERE project_id = ?').get(config.projectId) ?? null;
    const receipt = activeVersionId ? db.prepare('SELECT result FROM command_receipts WHERE key = ?').get(`plan-approval/${activeVersionId}`) as { result: string } | undefined : undefined;
    const localReceipt = activeVersionId ? db.prepare('SELECT result FROM command_receipts WHERE key = ?').get(`local-plan-approval/${activeVersionId}`) as { result: string } | undefined : undefined;
    const unknown = db.prepare("SELECT COUNT(*) AS n FROM external_operations WHERE json_extract(data,'$.status') IN ('UNKNOWN','MANUAL_REVIEW','RECONCILING')").get() as { n: number };
    const unfenced = db.prepare("SELECT state, COUNT(*) AS n FROM workspace_fences GROUP BY state").all() as { state: string; n: number }[];
    return {
      projectId: config.projectId, planId: config.planId, activeVersionId,
      planHash: contentHash,
      approvalReceipt: receipt ? 'PRESENT' : 'MISSING',
      localApproval: localReceipt ? 'PRESENT' : 'MISSING',
      approvalMode: config.approval.mode,
      rejection: activeVersionId ? readPlanRejection(db, activeVersionId) : null,
      hostControl: security.hostControl(config.projectId) ?? null,
      hostLease: lease,
      unknownOperations: unknown.n,
      fences: unfenced,
      mode: config.mode,
      worker: config.worker ? { user: config.worker.user, bootstrap: config.worker.bootstrap, secretFile: config.worker.secretFile } : null,
      boundaryProof: config.boundaryProof?.path ?? null,
      models: {
        planner: `${config.models.planner.providerId}/${config.models.planner.model}`,
        reviewer: `${(config.models.reviewer ?? config.models.planner).providerId}/${(config.models.reviewer ?? config.models.planner).model}`,
        builder: `${config.models.builder.providerId}/${config.models.builder.model}`,
      },
      inWindow: inNightWindow(runtime.now(), config.night),
      nextWindowAt: nextWindowStart(runtime.now(), config.night),
    };
  }
  finally { db.close(); }
}

if (command === 'status') {
  console.log(JSON.stringify(readOnlyStatus(), null, 2));
}
else if (command === 'verify') {
  const status = readOnlyStatus();
  const operator = currentOperatorIdentity();
  const problems: string[] = [];
  const approvalRequired = config.approval.requireReceipt;
  if (approvalRequired) {
    const localReceipt = activeApprovalState(config, status);
    if (localReceipt !== 'PRESENT') problems.push(config.approval.mode === 'SEALED' ? 'APPROVAL_RECEIPT_MISSING' : 'LOCAL_APPROVAL_MISSING');
  }
  if (status.rejection !== null) problems.push('PLAN_REJECTED_BY_OPERATOR');
  if (config.mode === 'ISOLATED') {
    if (!config.worker) problems.push('HOST_WORKER_PRINCIPAL_NOT_SEPARATED');
    else if (!existsSync(config.worker.secretFile)) problems.push('WORKER_SECRET_MISSING');
    if (!config.boundaryProof || !existsSync(config.boundaryProof.path)) problems.push('BOUNDARY_PROOF_MISSING');
  }
  for (const [role, spec] of [['planner', config.models.planner], ['reviewer', config.models.reviewer ?? config.models.planner], ['builder', config.models.builder]] as const) {
    if (!process.env[spec.credentialEnv]) problems.push(`PROVIDER_CREDENTIAL_MISSING:${role}:${spec.credentialEnv}`);
  }
  console.log(JSON.stringify({ ok: problems.length === 0, problems, operator: { account: operator.account, sid: operator.sid }, status }, null, 2));
  process.exit(problems.length === 0 ? 0 : 3);
}
else if (command === 'start') {
  const pid = acquireHostLock(config.control.lockPath);
  const planVersion = (() => {
    const db = openDatabase(config.dbPath, 20000);
    try {
      const row = db.prepare('SELECT active_version_id FROM plans WHERE id = ?').get(config.planId) as { active_version_id: string | null } | undefined;
      return row?.active_version_id ?? null;
    } finally { db.close(); }
  })();
  if (!planVersion) {
    console.error('ACTIVE_VERSION_MISSING');
    process.exit(2);
  }

  // A durable STOP from a previous run must not be silently overridden: the
  // operator has to clear it explicitly (resume) before work can restart.
  {
    const db = openDatabase(config.dbPath, 20000);
    try {
      migrate(db, acceptanceMigrations);
      const security = new RuntimeSecurity(db);
      const previous = security.hostControl(config.projectId);
      if (previous && ['STOPPED', 'STOP_REQUESTED'].includes(previous.action)) {
        writeFileSync(config.control.statusPath, JSON.stringify({ state: 'STOPPED', pid, reason: `previous control ${previous.action}`, at: runtime.now() }, null, 2));
        try { unlinkSync(config.control.lockPath); } catch { /* already gone */ }
        console.error(`HOST_STOPPED_BY_OPERATOR: previous control ${previous.action}`);
        process.exit(0);
      }
      security.requestHostControl(config.projectId, 'HOST_STARTED', `host-cli:${pid}`, 'Production Host started');
      const pauseWanted = !!previous && ['PAUSE_REQUESTED', 'PAUSED'].includes(previous.action);
      if (pauseWanted) security.requestHostControl(config.projectId, 'PAUSE_REQUESTED', `host-cli:${pid}`, 'Preserved pause intent across Host restart');
    } finally { db.close(); }
  }

  try {
    const assembly = await assembleProductionHost(config, { runtime });
    console.log(JSON.stringify({
      event: 'HOST_ASSEMBLED', pid, projectId: config.projectId, planVersionId: assembly.planVersionId,
      dshVersion: assembly.dshVersion, boundary: assembly.boundary.ok, approval: assembly.approval,
      worker: config.worker?.user ?? 'SHARED_PRINCIPAL_DISCLOSED',
    }, null, 2));
    const security = assembly.host.security;
    const result = await runHostLoop({
      host: assembly.host, core: assembly.core, kernel: assembly.kernel, budget: assembly.budget,
      store: assembly.store, security, projectId: config.projectId, planVersionId: assembly.planVersionId,
      night: config.night, control: config.control, dbPath: config.dbPath, pid,
      ...(config.maxRunMs !== undefined ? { maxRunMs: config.maxRunMs } : {}),
      statusExtra: () => ({
        ...assembly.workerState(),
        mode: config.mode,
        models: assembly.models.map(entry => ({ role: entry.role, provider: entry.spec.providerId, model: entry.spec.model })),
        dshVersion: assembly.dshVersion,
        boundary: { verified: assembly.boundary.ok, model: config.worker ? 'SEPARATED_PRINCIPAL' : 'SHARED_PRINCIPAL', reason: assembly.boundary.ok ? null : assembly.boundary.reason },
        approval: assembly.approval,
      }),
      reportExtra: () => ({
        mode: config.mode,
        models: assembly.models.map(entry => ({ role: entry.role, provider: entry.spec.providerId, model: entry.spec.model })),
        worker: config.worker?.user ?? null,
        dshVersion: assembly.dshVersion,
        boundaryModel: config.worker ? 'SEPARATED_PRINCIPAL' : 'SHARED_PRINCIPAL',
      }),
      onStopped: async (state, reason) => {
        security.requestHostControl(config.projectId, 'STOPPED', `host-cli:${pid}`, reason ?? state);
      },
    });
    await assembly.shutdown();
    try { if (existsSync(config.control.lockPath)) unlinkSync(config.control.lockPath); } catch { /* stale lock is reclaimable */ }
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 500) : 'HOST_ERROR';
    try { writeFileSync(config.control.statusPath, JSON.stringify({ state: 'BLOCKED_HUMAN_ACTION', reason: message, pid, at: runtime.now() }, null, 2)); } catch { /* best effort */ }
    try { if (existsSync(config.control.lockPath)) unlinkSync(config.control.lockPath); } catch { /* stale lock is reclaimable */ }
    console.error(`HOST_START_FAILED:${message}`);
    process.exit(2);
  }
}
else usage();
void resolve;
