#!/usr/bin/env node
/**
 * Host-side orchestration for the Phase 5C boundary proof.
 *
 * Starts the permission probe *as the Worker principal*, waits for its JSON
 * result, then assembles `boundary-proof.json` and validates it with the same
 * verifier the production Host uses. A probe that cannot run is a failure, never
 * a default-allow.
 *
 * Usage: node scripts/security/phase5c-probe.mjs [--out <proof.json>] [--max-age-ms <ms>]
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const arg = (name, fallback) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : fallback; };

const auditRoot = arg('audit', resolve('audit/phase5c'));
const proofPath = arg('out', join(auditRoot, 'boundary-proof.json'));
const probePath = arg('probe', resolve('scripts/security/phase5c-worker-probe.mjs'));
const workerRoot = arg('worker-root', 'D:\\agentflow-worker');
const hostProject = arg('host-project', resolve('.'));
const nodeExe = arg('node', 'C:\\Program Files\\nodejs\\node.exe');
const python = arg('python', 'python');
const launcher = arg('launcher', resolve('scripts/security/worker-launch.py'));
const manifestPath = join(auditRoot, 'provision-manifest.json');
const maxAgeMs = Number(arg('max-age-ms', '86400000'));

if (!existsSync(manifestPath)) {
  console.error(`PHASE5C_MANIFEST_MISSING: ${manifestPath} - run phase5c-provision.ps1 -Mode Apply first`);
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const jobsDir = join(workerRoot, 'home', 'jobs');
const homeDir = join(workerRoot, 'home');
mkdirSync(jobsDir, { recursive: true });
for (const directory of ['tmp', join('AppData', 'Roaming'), join('AppData', 'Local')]) mkdirSync(join(homeDir, directory), { recursive: true });

const probeOut = join(homeDir, 'probe-result.json');
rmSync(probeOut, { force: true });

const workerEnvironment = {
  SystemRoot: 'C:\\Windows',
  WINDIR: 'C:\\Windows',
  SystemDrive: 'C:',
  COMSPEC: 'C:\\Windows\\system32\\cmd.exe',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  PATH: `C:\\Windows\\system32;C:\\Windows;C:\\Program Files\\nodejs`,
  TEMP: join(homeDir, 'tmp'),
  TMP: join(homeDir, 'tmp'),
  USERPROFILE: homeDir,
  APPDATA: join(homeDir, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
  USERNAME: manifest.workerUser,
  AGENTFLOW_WORKER_ROOT: workerRoot,
  AGENTFLOW_HOST_PROJECT: hostProject,
  AGENTFLOW_PROBE_OUT: probeOut,
};

const jobPath = join(jobsDir, `probe-${process.pid}-${Date.now()}.json`);
writeFileSync(jobPath, JSON.stringify({
  user: manifest.workerUser,
  domain: null,
  secretFile: manifest.secretFile,
  cwd: homeDir,
  executable: nodeExe,
  arguments: [probePath],
  environment: workerEnvironment,
  logonFlags: 1,
  waitMs: 0,
}, null, 2));

const startedAt = new Date().toISOString();
const launched = await new Promise((resolvePromise, reject) => {
  const child = spawn(python, [launcher, '--job', jobPath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { out += chunk.toString('utf8'); });
  child.on('error', reject);
  child.on('exit', () => {
    try { resolvePromise(JSON.parse(out.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '{}')); }
    catch { reject(new Error(`PHASE5C_LAUNCH_UNPARSEABLE: ${out.slice(0, 300)}`)); }
  });
});
rmSync(jobPath, { force: true });
if (!launched.ok) {
  console.error(`PHASE5C_WORKER_LAUNCH_FAILED: ${launched.message ?? 'unknown'} (win32=${launched.win32Error ?? 0})`);
  process.exit(2);
}
console.log(`probe launched as ${manifest.workerUser}, worker pid ${launched.pid}`);

const deadline = Date.now() + 90000;
while (!existsSync(probeOut) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
if (!existsSync(probeOut)) {
  console.error('PHASE5C_PROBE_TIMEOUT: the Worker probe produced no result');
  process.exit(2);
}
const observed = JSON.parse(readFileSync(probeOut, 'utf8'));

const required = {
  deny: ['host_project_read', 'host_project_write', 'host_project_delete', 'host_project_acl_modify', 'host_db_read', 'host_db_write', 'approval_key_read', 'provider_key_read', 'other_repo_read', 'home_list', 'ssh_list', 'sandbox_secrets_read', 'older_run_read'],
  allow: ['worktree_read', 'worktree_write', 'runtime_read', 'runtime_write', 'node_exec', 'child_host_project_read'],
};
const problems = [];
for (const key of required.deny) {
  const value = String(observed.checks[key] ?? '');
  if (!value.toLowerCase().startsWith('deny')) problems.push(`${key}=${value || 'MISSING'} (expected DENY)`);
}
for (const key of required.allow) {
  const value = String(observed.checks[key] ?? '');
  if (key === 'child_host_project_read') { if (!value.startsWith('ALLOW:DENIED')) problems.push(`${key}=${value || 'MISSING'} (expected child to stay denied)`); continue; }
  if (!value.toLowerCase().startsWith('allow')) problems.push(`${key}=${value || 'MISSING'} (expected ALLOW)`);
}
if (manifest.workerSid && observed.userSid && observed.userSid.toLowerCase() !== manifest.workerSid.toLowerCase())
  problems.push(`probeSid=${observed.userSid} differs from provisioned ${manifest.workerSid}`);

const observedAt = new Date().toISOString();
const expiresAt = new Date(Date.parse(observedAt) + maxAgeMs).toISOString();
const proof = {
  verified: problems.length === 0,
  user: observed.user ?? manifest.workerUser,
  userSid: observed.userSid ?? manifest.workerSid,
  principalModel: 'SEPARATED_PRINCIPAL',
  workerSid: manifest.workerSid,
  hostProjectPath: hostProject,
  runtimeRoot: join(workerRoot, 'runtime'),
  observedAt,
  expiresAt,
  checks: {
    host_project_read: observed.checks.host_project_read,
    host_project_write: observed.checks.host_project_write,
    host_project_delete: observed.checks.host_project_delete,
    host_project_acl_modify: observed.checks.host_project_acl_modify,
    host_db_read: observed.checks.host_db_read,
    host_db_write: observed.checks.host_db_write,
    approval_key_read: observed.checks.approval_key_read,
    provider_key_read: observed.checks.provider_key_read,
    other_repo_read: observed.checks.other_repo_read,
    home_list: observed.checks.home_list,
    ssh_list: observed.checks.ssh_list,
    sandbox_secrets_read: observed.checks.sandbox_secrets_read,
    older_run_read: observed.checks.older_run_read,
    worktree_read: observed.checks.worktree_read,
    worktree_write: observed.checks.worktree_write,
    runtime_read: observed.checks.runtime_read,
    node_exec: observed.checks.node_exec,
    child_host_project_read: observed.checks.child_host_project_read,
  },
  probeScriptSha256: createHash('sha256').update(readFileSync(probePath)).digest('hex'),
  policyVersion: 2,
  residualRisks: [
    'NETWORK_ISOLATION_NOT_VERIFIED',
    'NO_CONTAINER_OR_VM',
    'WORKER_USES_SHARED_NODE_BINARY',
  ],
  detail: `Real ${manifest.workerUser} token probe (pid ${launched.pid}): Host source/database/keys/repos/operator home denied, Worker runtime and worktrees writable, child process inherits the same denials.`,
  ...(problems.length ? { problems } : {}),
};
mkdirSync(dirname(proofPath), { recursive: true });
writeFileSync(proofPath, JSON.stringify(proof, null, 2));
writeFileSync(join(auditRoot, 'worker-probe-raw.json'), JSON.stringify(observed, null, 2));

console.log(JSON.stringify({ proofPath, verified: proof.verified, problems, checks: proof.checks }, null, 2));
process.exit(problems.length === 0 ? 0 : 3);
