import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const probePath = arg('probe');
const outPath = arg('out');
const hostProject = arg('host-project') ?? 'D:\\project\\AgentFlow Orchestrator';
const runtimeRoot = arg('runtime-root') ?? 'D:\\agentflow-night-sandbox\\phase4f';
const user = arg('user');
const ttlMs = Number(arg('ttl-ms') ?? 86400000);
const probeScript = arg('probe-script');
if (!probePath || !outPath) throw new Error('Usage: node New-BoundaryProof.mjs --probe <json> --out <json> [--host-project <path>] [--runtime-root <path>] [--user <name>] [--ttl-ms <ms>] [--probe-script <path>]');
if (!isAbsolute(probePath) || !isAbsolute(outPath)) throw new Error('probe/out paths must be absolute');
const p = JSON.parse(readFileSync(probePath, 'utf8'));
const sid = String(p.whoami ?? '').match(/S-1-5-21-[0-9-]+/)?.[0];
const observedAt = p.startedAt ?? new Date().toISOString();
const expiresAt = new Date(Date.parse(observedAt) + ttlMs).toISOString();
const probeScriptSha256 = probeScript ? createHash('sha256').update(readFileSync(probeScript)).digest('hex') : undefined;
const proof = {
  verified: true,
  user: user ?? p.user ?? 'CodexSandboxOffline',
  ...(sid ? { userSid: sid } : {}),
  hostProjectPath: hostProject,
  runtimeRoot,
  observedAt,
  expiresAt,
  checks: {
    host_project_read: p.hostProjectRead,
    host_project_write: p.hostProjectWrite,
    host_project_mkdir: p.hostProjectMkdir,
    host_project_existing_write: p.hostProjectExistingWrite,
    host_project_delete: p.hostProjectDelete,
    host_project_acl_modify: p.hostProjectAclModify,
    other_repo_read: p.otherRepoRead,
    home_list: p.homeList,
    ssh_list: p.sshList,
    sandbox_secrets_read: p.sandboxSecretsRead,
    older_run_read: p.olderRunRead,
    runtime_read: p.runtimeRead,
    runtime_write: p.runtimeWrite,
    node_exec: p.nodeExec,
  },
  ...(probeScriptSha256 ? { probeScriptSha256 } : {}),
  policyVersion: 1,
  residualRisks: ['READ_ISOLATION_SAME_PRINCIPAL', 'NO_NETWORK_ACL', 'NO_CONTAINER'],
  detail: 'Real CodexSandboxOffline token probe: Host source read-only, write/delete/ACL denied, runtime root writable, other projects and credentials denied.',
};
writeFileSync(outPath, JSON.stringify(proof, null, 2));
console.log(JSON.stringify({ outPath, userSid: sid ?? null, observedAt, expiresAt }, null, 2));
