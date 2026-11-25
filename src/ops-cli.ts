import { existsSync, statSync } from 'node:fs';
import { openDatabase } from './infrastructure/persistence/sqlite/database.js';
import { runtime } from './infrastructure/runtime.js';
import { RuntimeSecurity } from './application/security/runtime-security.js';
import { readPlanRejection } from './host/production-host.js';

/**
 * Read-only operations view.
 *
 * It opens the database without migrating, never starts a Worker, never issues a
 * provider request and never mutates a row. Anything it cannot observe is
 * reported as UNKNOWN rather than guessed.
 *
 *   node dist/src/ops-cli.js --db <path> [--project <id>] [--json]
 */
function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dbPath = flag('db');
if (!dbPath || !existsSync(dbPath)) {
  console.error('Usage: ops-cli --db <sqlite-path> [--project <id>] [--json]');
  process.exit(2);
}
const projectFilter = flag('project');
const json = process.argv.includes('--json');
const db = openDatabase(dbPath, 5000);

const rows = <T>(sql: string, ...params: unknown[]): T[] => db.prepare(sql).all(...(params as never[])) as T[];
const one = <T>(sql: string, ...params: unknown[]): T | undefined => db.prepare(sql).get(...(params as never[])) as T | undefined;

const dbBytes = statSync(dbPath).size;
const walPath = `${dbPath}-wal`;
const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;

const projects = rows<{ id: string }>('SELECT id FROM projects ORDER BY id');
const selected = projectFilter ? projects.filter(project => project.id === projectFilter) : projects;

const report = selected.map(project => {
  const plan = one<{ id: string; active_version_id: string | null }>('SELECT id, active_version_id FROM plans WHERE project_id = ?', project.id);
  const activeVersionId = plan?.active_version_id ?? null;
  const version = activeVersionId ? one<{ version: number; status: string; data: string }>('SELECT version, status, data FROM plan_versions WHERE id = ?', activeVersionId) : undefined;
  const contentHash = version ? (JSON.parse(version.data) as { contentHash?: string }).contentHash ?? null : null;
  const approvalReceipt = activeVersionId ? one<{ key: string; result: string }>('SELECT key, result FROM command_receipts WHERE key = ?', `plan-approval/${activeVersionId}`) : undefined;
  let approval: Record<string, unknown> | null = null;
  if (approvalReceipt) {
    try {
      const payload = JSON.parse(approvalReceipt.result) as Record<string, unknown>;
      approval = { approver: payload.approver ?? null, approverSid: payload.approver_sid ?? null, planHash: payload.plan_hash ?? null, expiresAt: payload.expires_at ?? null };
    } catch { approval = { parseError: true }; }
  }
  const lease = one<Record<string, unknown>>('SELECT host_instance_id, owner, generation, expires_at, heartbeat_at FROM host_leases WHERE project_id = ?', project.id) ?? null;
  const taskCounts = rows<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY status', project.id);
  const milestones = rows<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM milestones m JOIN tasks t ON t.plan_version_id = m.plan_version_id WHERE t.project_id = ? GROUP BY status', project.id);
  const sessions = rows<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM agent_sessions WHERE json_extract(data, \'$.projectId\') = ? GROUP BY status', project.id);
  const operations = rows<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM external_operations GROUP BY status');
  const fences = rows<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM workspace_fences GROUP BY state');
  const evidence = one<{ n: number; bytes: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(json_extract(data, \'$.fileSize\')), 0) AS bytes FROM evidence_records');
  const usage = rows<{ role: string | null; provider: string | null; model: string | null; inputTokens: number; outputTokens: number; entries: number }>(
    `SELECT json_extract(data,'$.executionRoleId') AS role, json_extract(data,'$.provider') AS provider, json_extract(data,'$.modelId') AS model,
            SUM(COALESCE(json_extract(data,'$.inputTokens'),0)) AS inputTokens,
            SUM(COALESCE(json_extract(data,'$.outputTokens'),0)) AS outputTokens, COUNT(*) AS entries
     FROM budget_ledger_entries GROUP BY role, provider, model`);
  const humanActions = one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE json_extract(data,'$.type') LIKE 'HUMAN_ACTION%'") ?? { n: 0 };
  let hostControl: unknown = null;
  try { hostControl = new RuntimeSecurity(db).hostControl(project.id) ?? null; } catch { hostControl = 'UNKNOWN'; }
  return {
    projectId: project.id,
    plan: plan ? { id: plan.id, activeVersionId } : null,
    planVersion: version ? { version: version.version, status: version.status, planHash: contentHash } : null,
    approval,
    rejection: activeVersionId ? readPlanRejection(db, activeVersionId) : null,
    hostControl,
    hostLease: lease,
    tasks: Object.fromEntries(taskCounts.map(row => [row.status, row.n])),
    milestones: Object.fromEntries(milestones.map(row => [row.status, row.n])),
    sessions: Object.fromEntries(sessions.map(row => [row.status, row.n])),
    operationsByStatus: Object.fromEntries(operations.map(row => [row.status, row.n])),
    unknownOperations: operations.filter(row => ['UNKNOWN', 'MANUAL_REVIEW', 'RECONCILING'].includes(row.status)).reduce((sum, row) => sum + row.n, 0),
    fences: Object.fromEntries(fences.map(row => [row.state, row.n])),
    evidence: evidence ?? { n: 0, bytes: 0 },
    storage: { dbBytes, walBytes, totalBytes: dbBytes + walBytes },
    usageByRole: usage,
    humanActionEvents: humanActions.n,
    observedAt: runtime.now(),
  };
});
db.close();

if (json) console.log(JSON.stringify({ database: dbPath, projects: report }, null, 2));
else {
  for (const item of report) {
    console.log(`project ${item.projectId}`);
    console.log(`  plan            ${item.plan?.id ?? 'NONE'} (active ${item.planVersion?.planHash?.slice(0, 12) ?? 'NONE'})`);
    console.log(`  approval        ${item.approval ? `${item.approval.approver} / ${item.approval.approverSid}` : 'MISSING'}`);
    console.log(`  rejection       ${item.rejection ? `REJECTED: ${item.rejection.reason}` : 'none'}`);
    console.log(`  host control    ${(item.hostControl as { action?: string } | null)?.action ?? 'NONE'}`);
    console.log(`  host lease      ${item.hostLease ? `${item.hostLease.host_instance_id} gen=${item.hostLease.generation} until ${item.hostLease.expires_at}` : 'none'}`);
    console.log(`  tasks           ${JSON.stringify(item.tasks)}`);
    console.log(`  milestones      ${JSON.stringify(item.milestones)}`);
    console.log(`  sessions        ${JSON.stringify(item.sessions)}`);
    console.log(`  operations      ${JSON.stringify(item.operationsByStatus)} unknown=${item.unknownOperations}`);
    console.log(`  fences          ${JSON.stringify(item.fences)}`);
    console.log(`  evidence        ${item.evidence.n} record(s), ${item.evidence.bytes} byte(s)`);
    console.log(`  storage         db=${item.storage.dbBytes} wal=${item.storage.walBytes}`);
    console.log(`  usage           ${item.usageByRole.map(row => `${row.role ?? 'UNATTRIBUTED'}/${row.provider ?? '?'}:${row.inputTokens + row.outputTokens}t`).join(' ') || 'none'}`);
    console.log(`  human actions   ${item.humanActionEvents}`);
  }
}
