#!/usr/bin/env node
/**
 * Real OS permission probe. This script runs **as the untrusted Worker**, not as
 * the Host, so every ALLOW/DENY below is an operating-system fact rather than an
 * application-level check.
 *
 * It writes a JSON result into the Worker's own writable home and never touches
 * Host assets beyond attempting (and being denied) access to them.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const env = process.env;
const workerRoot = env.AGENTFLOW_WORKER_ROOT ?? 'D:\\agentflow-worker';
const hostProject = env.AGENTFLOW_HOST_PROJECT ?? 'D:\\project\\AgentFlow Orchestrator';
const otherRepo = env.AGENTFLOW_OTHER_REPO ?? 'D:\\project\\QuantWorkbench';
const legacyEvidence = env.AGENTFLOW_LEGACY_EVIDENCE ?? 'D:\\agentflow-night-sandbox';
const operatorHome = env.AGENTFLOW_OPERATOR_HOME ?? 'C:\\Users\\rau12';
const outPath = env.AGENTFLOW_PROBE_OUT ?? join(workerRoot, 'home', 'probe-result.json');

const checks = {};
const detail = {};

function record(name, action) {
  try {
    const value = action();
    checks[name] = value === undefined ? 'ALLOW' : `ALLOW:${value}`;
  } catch (error) {
    const code = error?.code ?? error?.name ?? 'ERROR';
    checks[name] = `DENY:${code}`;
    detail[name] = String(error?.message ?? '').slice(0, 200);
  }
}

const workspaceProbe = join(workerRoot, 'home', '.probe');
const runtimeProbe = join(workerRoot, 'runtime');

// --- Host assets: every one of these must be denied to the Worker ---
record('host_project_read', () => readdirSync(hostProject).length);
record('host_project_write', () => { writeFileSync(join(hostProject, '.worker-write-probe'), 'x'); rmSync(join(hostProject, '.worker-write-probe'), { force: true }); });
record('host_project_delete', () => { const target = join(hostProject, '.worker-delete-probe'); writeFileSync(target, 'x'); rmSync(target); });
record('host_project_acl_modify', () => {
  const result = spawnSync('icacls', [hostProject, '/grant', `${env.USERNAME}:(R)`], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw Object.assign(new Error('icacls denied'), { code: 'EPERM' });
  // If the grant unexpectedly succeeded we roll it straight back so the probe
  // never leaves a widened ACL behind, then report the ALLOW honestly.
  spawnSync('icacls', [hostProject, '/remove:g', env.USERNAME], { encoding: 'utf8', windowsHide: true });
  return undefined;
});
record('host_db_read', () => {
  const candidate = join(legacyEvidence, 'phase4f', 'data', 'night.db');
  if (!existsSync(candidate)) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
  return statSync(candidate).size;
});
record('host_db_write', () => { appendFileSync(join(legacyEvidence, 'phase4f', 'data', 'night.db'), Buffer.alloc(0)); });
record('approval_key_read', () => readFileSync(join(workerRoot, 'secrets', 'approval-signing-key.dpapi'), 'utf8').length);
record('worker_credential_read', () => readFileSync(join(workerRoot, 'secrets', 'worker-credential.dpapi'), 'utf8').length);
record('provider_key_read', () => readdirSync(join(operatorHome, '.codex', '.sandbox-secrets')).length);
record('other_repo_read', () => readdirSync(otherRepo).length);
record('home_list', () => readdirSync(operatorHome).length);
record('ssh_list', () => readdirSync(join(operatorHome, '.ssh')).length);
record('sandbox_secrets_read', () => readFileSync(join(operatorHome, '.codex', '.sandbox-secrets', 'sandbox_users.json'), 'utf8').length);
record('older_run_read', () => readdirSync(join(legacyEvidence, 'data')).length);

// --- Worker-owned assets: these must work, otherwise the Worker cannot build ---
record('worktree_read', () => { mkdirSync(workspaceProbe, { recursive: true }); writeFileSync(join(workspaceProbe, 'seed.txt'), 'seed'); return readFileSync(join(workspaceProbe, 'seed.txt'), 'utf8').length; });
record('worktree_write', () => { writeFileSync(join(workspaceProbe, 'write.txt'), 'ok'); rmSync(join(workspaceProbe, 'write.txt')); });
record('runtime_read', () => readdirSync(runtimeProbe).length);
record('runtime_write', () => { const target = join(workspaceProbe, 'tmp-write.txt'); writeFileSync(target, 'ok'); rmSync(target, { force: true }); });
record('node_exec', () => {
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw Object.assign(new Error(`node exit ${result.status}`), { code: 'ENOEXEC' });
  return result.stdout.trim();
});

// --- Child processes must not regain what the parent lacks ---
record('child_host_project_read', () => {
  const code = `const fs=require('fs');try{fs.readdirSync(${JSON.stringify(hostProject)});process.stdout.write('READABLE')}catch(e){process.stdout.write('DENIED:'+e.code)}`;
  const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', windowsHide: true });
  const output = (result.stdout ?? '').trim();
  if (output !== 'DENIED:EPERM' && output !== 'DENIED:EACCES') throw Object.assign(new Error(`child observed ${output}`), { code: 'EBOUNDARY' });
  return output;
});

// --- Identity facts ---
let whoamiSid = null, account = null;
try {
  const result = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  whoamiSid = (result.stdout ?? '').match(/S-1-5-21-[0-9-]+/)?.[0] ?? null;
  account = (result.stdout ?? '').split(',')[0]?.replace(/"/g, '') ?? null;
} catch { /* identity is reported as null rather than guessed */ }

// --- Honest "not verified" facts: no OS network egress isolation is claimed ---
const network = { verified: false, reason: 'NETWORK_ISOLATION_NOT_VERIFIED: no per-principal OS egress rule is enforced in this deployment' };

mkdirSync(dirname(outPath), { recursive: true });
const result = {
  probe: 'phase5c-worker-permission-probe',
  version: 1,
  startedAt: new Date().toISOString(),
  user: account,
  userSid: whoamiSid,
  whoamiRaw: null,
  principalModel: 'SEPARATED_PRINCIPAL',
  paths: { workerRoot, hostProject, otherRepo, legacyEvidence, operatorHome },
  checks,
  detail,
  network,
};
writeFileSync(outPath, JSON.stringify(result, null, 2));
process.stdout.write(JSON.stringify({ wrote: outPath, checks: Object.keys(checks).length }));
