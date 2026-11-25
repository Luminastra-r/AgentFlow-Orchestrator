import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { openDatabase, migrate, acceptanceMigrations } from './infrastructure/persistence/sqlite/database.js';
import { SqliteExecutionStore } from './infrastructure/persistence/sqlite/execution-store.js';
import { SqliteUnitOfWork } from './infrastructure/persistence/sqlite/unit-of-work.js';
import { ExecutionKernel } from './application/execution/kernel.js';
import { runtime } from './infrastructure/runtime.js';
import { Core } from './application/core.js';
import { RuntimeSecurity } from './application/security/runtime-security.js';
import { HumanActionService } from './application/autonomy/coordination.js';
import { issueApprovalToken, loadApprovalSecret, readPlanApproval, recordPlanApproval } from './application/security/approval-token.js';
import { assertOperatorIdentity, currentOperatorIdentity } from './application/security/operator-identity.js';
import { EvidenceService } from './application/execution/evidence.js';
import { LocalEvidenceFiles } from './infrastructure/evidence/local-files.js';
import { z } from 'zod';

/** Durable operator rejection. The Host refuses to start a plan version that
 * carries a rejection for its current content hash. */
const PlanRejectionSchema = z.strictObject({
  plan_version_id: z.string().min(1), project_id: z.string().min(1), plan_hash: z.string().min(1),
  reason: z.string().min(1), approver: z.string().min(1), approver_sid: z.string().min(1), rejected_at: z.string().min(1),
});

/**
 * Trusted operator CLI.
 *
 * Every mutating command derives the approver account *and* SID from the live
 * Windows process token. There is no `--approver`/`--sid` flag that could be
 * filled in by a model, a config file or a forged tool call: the only way to sign
 * is to be logged in as the Operator and to be able to unseal the DPAPI key.
 */
function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function required(name: string): string {
  const value = flag(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function usage(): never {
  console.error('Trusted operator CLI (approver identity is read from the Windows token)');
  console.error('  pending [--project <id>]                 list plan versions awaiting approval');
  console.error('  show <planVersionId>                     show scope, hash and tasks of a plan version');
  console.error('  approve <planVersionId> [--ttl-minutes N] [--activate] [--contract-hash <hash>]');
  console.error('  reject <planVersionId> --reason <text>   record a durable rejection for a plan version');
  console.error('  human-actions --project <id> [--db <path>]');
  console.error('  pause|resume --project <id> [--db <path>]');
  console.error('  status --project <id> [--db <path>]      approval receipt + host control + lease');
  console.error('  issue ... / apply <db> <token>           legacy two-step signing');
  process.exit(2);
}

function dbPath(): string {
  return flag('db') ?? required('db');
}

function open(dbFile: string) {
  const db = openDatabase(dbFile, 20000);
  migrate(db, acceptanceMigrations);
  const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
  const core = new Core(new SqliteUnitOfWork(db), runtime);
  return { db, kernel, core };
}

function planVersionRow(dbFile: string, planVersionId: string) {
  const db = openDatabase(dbFile, 20000);
  try {
    const row = db.prepare('SELECT pv.id, pv.plan_id, pv.version, pv.status, pv.data, p.project_id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.id = ?')
      .get(planVersionId) as { id: string; plan_id: string; version: number; status: string; data: string; project_id: string } | undefined;
    if (!row) throw new Error(`PLAN_VERSION_MISSING: ${planVersionId}`);
    const parsed = JSON.parse(row.data) as { contentHash: string; tasks?: unknown[]; approval?: unknown };
    return { ...row, contentHash: parsed.contentHash, approval: parsed.approval ?? null };
  } finally { db.close(); }
}

const command = process.argv[2];

if (command === 'pending') {
  const dbFile = dbPath();
  const db = openDatabase(dbFile, 20000);
  try {
    const rows = (flag('project') ?? '') !== ''
      ? db.prepare("SELECT pv.id, pv.version, pv.status, p.project_id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE p.project_id = ? AND pv.status = 'DRAFT' ORDER BY pv.version DESC").all(flag('project')!)
      : db.prepare("SELECT pv.id, pv.version, pv.status, p.project_id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE pv.status = 'DRAFT' ORDER BY pv.version DESC").all();
    console.log(JSON.stringify({ pending: rows }, null, 2));
  } finally { db.close(); }
}
else if (command === 'show') {
  const id = process.argv[3];
  if (!id) usage();
  const row = planVersionRow(dbPath(), id);
  const { core } = open(dbPath());
  const tasks = core.tasks(id).map(task => ({ key: task.spec.key, title: task.spec.title, status: task.status }));
  console.log(JSON.stringify({ planVersionId: row.id, projectId: row.project_id, planId: row.plan_id, version: row.version, status: row.status, planHash: row.contentHash, approved: row.approval !== null, tasks }, null, 2));
}
else if (command === 'approve') {
  const id = process.argv[3];
  if (!id) usage();
  const dbFile = dbPath();
  const row = planVersionRow(dbFile, id);
  if (row.status === 'APPROVED') throw new Error('PLAN_VERSION_ALREADY_APPROVED: create a new version for a new scope');
  const ttlMinutes = Number(flag('ttl-minutes') ?? 720);
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > 24 * 60) throw new Error('--ttl-minutes must be between 1 and 1440');
  const identity = currentOperatorIdentity();
  const issuedAt = new Date(), expiresAt = new Date(issuedAt.getTime() + ttlMinutes * 60_000);
  const contractHash = flag('contract-hash');
  const { db, kernel, core } = open(dbFile);
  try {
    const token = issueApprovalToken({
      version: 1, token_id: randomUUID(), project_id: row.project_id, plan_version_id: row.id,
      plan_hash: row.contentHash, ...(contractHash ? { contract_hash: contractHash } : {}),
      scope: 'PLAN_APPROVAL', approver: identity.account, approver_sid: identity.sid,
      issued_at: issuedAt.toISOString(), expires_at: expiresAt.toISOString(), nonce: randomUUID(),
    }, loadApprovalSecret(process.env, { requireSealed: true }));
    const recorded = recordPlanApproval(kernel, token, loadApprovalSecret(process.env, { requireSealed: true }), {
      project_id: row.project_id, plan_version_id: row.id, plan_hash: row.contentHash,
      ...(contractHash ? { contract_hash: contractHash } : {}), scope: 'PLAN_APPROVAL',
    });
    // The state machine keeps its own approval record; both must carry the same
    // hash or the Host gate will reject the pair.
    const version = core.getVersion(row.id);
    core.approveVersion(row.id, version.rowVersion, row.contentHash, `${identity.account}`, `approval-cli/${recorded.record.payload.token_id}`);
    if (process.argv.includes('--activate')) {
      const plan = core.getPlan(row.plan_id);
      core.activateVersion(row.id, plan.activeVersionId ?? null, `approval-cli-activate/${recorded.record.payload.token_id}`);
      core.refreshReadiness(row.id, `approval-cli-ready/${recorded.record.payload.token_id}`);
    }
    console.log(JSON.stringify({
      approved: true, fresh: recorded.fresh, planVersionId: row.id, planHash: row.contentHash,
      approver: identity.account, approverSid: identity.sid, expiresAt: expiresAt.toISOString(),
      activated: process.argv.includes('--activate'),
    }, null, 2));
  } finally { db.close(); }
}
else if (command === 'reject') {
  const id = process.argv[3];
  const reason = required('reason');
  if (!id) usage();
  const dbFile = dbPath();
  const row = planVersionRow(dbFile, id);
  const identity = currentOperatorIdentity();
  const { db, kernel } = open(dbFile);
  try {
    const record = { plan_version_id: id, project_id: row.project_id, plan_hash: row.contentHash, reason, approver: identity.account, approver_sid: identity.sid, rejected_at: runtime.now() };
    kernel.once('plan-rejection', `plan-rejection/${id}`, record, PlanRejectionSchema, () => record);
    console.log(JSON.stringify({ rejected: true, ...record }, null, 2));
  } finally { db.close(); }
}
else if (command === 'human-actions') {
  const dbFile = dbPath();
  const projectId = required('project');
  const { db, kernel } = open(dbFile);
  try {
    const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(flag('evidence') ?? 'D:\\agentflow-worker\\home\\evidence'));
    const service = new HumanActionService({ kernel, evidence });
    console.log(JSON.stringify({ actions: service.list(projectId) }, null, 2));
  } finally { db.close(); }
}
else if (command === 'pause' || command === 'resume') {
  const dbFile = dbPath();
  const projectId = required('project');
  const db = openDatabase(dbFile, 20000);
  try {
    const security = new RuntimeSecurity(db);
    const identity = currentOperatorIdentity();
    security.requestHostControl(projectId, command === 'pause' ? 'PAUSE_REQUESTED' : 'RESUMED', `${identity.account}`, `operator ${command} via approval-cli`);
    console.log(JSON.stringify({ projectId, action: command === 'pause' ? 'PAUSE_REQUESTED' : 'RESUMED', operator: identity.account, operatorSid: identity.sid, control: security.hostControl(projectId) }, null, 2));
  } finally { db.close(); }
}
else if (command === 'status') {
  const dbFile = dbPath();
  const projectId = required('project');
  const db = openDatabase(dbFile, 20000);
  try {
    const security = new RuntimeSecurity(db);
    const version = flag('plan-version');
    let approval: unknown = null;
    if (version) {
      const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
      const row = db.prepare('SELECT data FROM plan_versions WHERE id = ?').get(version) as { data: string } | undefined;
      const hash = row ? (JSON.parse(row.data) as { contentHash: string }).contentHash : '';
      approval = readPlanApproval(kernel, version, hash, runtime.now());
    }
    const lease = db.prepare('SELECT project_id, host_instance_id, owner, generation, expires_at, heartbeat_at FROM host_leases WHERE project_id = ?').get(projectId) ?? null;
    console.log(JSON.stringify({ projectId, hostControl: security.hostControl(projectId) ?? null, hostLease: lease, approval }, null, 2));
  } finally { db.close(); }
}
else if (command === 'issue') {
  // Legacy two-step signing. Identity still comes from the token, never a flag.
  const ttlMinutes = Number(flag('ttl-minutes') ?? 60);
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || ttlMinutes > 24 * 60) throw new Error('--ttl-minutes must be between 1 and 1440');
  const identity = assertOperatorIdentity({ ...(flag('sid') ? { sid: flag('sid')! } : {}), ...(flag('approver') ? { account: flag('approver')! } : {}) });
  const issuedAt = new Date(), expiresAt = new Date(issuedAt.getTime() + ttlMinutes * 60_000);
  const contractHash = flag('contract-hash');
  const token = issueApprovalToken({
    version: 1, token_id: randomUUID(), project_id: required('project'), plan_version_id: required('plan-version'),
    plan_hash: required('plan-hash'), ...(contractHash ? { contract_hash: contractHash } : {}),
    scope: required('scope'), approver: identity.account, approver_sid: identity.sid,
    issued_at: issuedAt.toISOString(), expires_at: expiresAt.toISOString(), nonce: randomUUID(),
  }, loadApprovalSecret());
  console.log(token);
}
else if (command === 'apply') {
  const dbFile = process.argv[3], token = process.argv[4];
  if (!dbFile || !token) usage();
  if (!existsSync(dbFile)) throw new Error(`DATABASE_MISSING: ${dbFile}`);
  const { db, kernel } = open(dbFile);
  try {
    const parts = token.split('.');
    if (parts.length !== 3) usage();
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { project_id?: string; plan_version_id?: string; plan_hash?: string; contract_hash?: string; scope?: string };
    if (!payload.project_id || !payload.plan_version_id || !payload.plan_hash || !payload.scope) usage();
    const result = recordPlanApproval(kernel, token, loadApprovalSecret(), {
      project_id: payload.project_id, plan_version_id: payload.plan_version_id, plan_hash: payload.plan_hash,
      ...(payload.contract_hash ? { contract_hash: payload.contract_hash } : {}),
      scope: payload.scope,
    });
    console.log(JSON.stringify({ fresh: result.fresh, planVersionId: result.record.payload.plan_version_id, planHash: result.record.payload.plan_hash, scope: result.record.payload.scope, approver: result.record.payload.approver, approverSid: result.record.payload.approver_sid, expiresAt: result.record.payload.expires_at }, null, 2));
  } finally { db.close(); }
}
else usage();
