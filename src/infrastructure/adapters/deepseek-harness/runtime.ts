import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { ensure } from '../../../domain/errors.js';
import { StdioJsonRpcPeer } from './stdio-peer.js';
import { launchWorkerProcess } from '../../security/worker-identity.js';

/**
 * Explicit description of an installed DSH runtime. Nothing is inferred from
 * PATH, npx, a shell launcher or the user's default DSH home.
 */
export const DshRuntimeConfigSchema = z.strictObject({
  executable: z.string().min(1),
  entry: z.string().min(1),
  dshHome: z.string().min(1),
  profile: z.literal('acp').default('acp'),
  permissionMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('read-only'),
  /** Optional absolute user overlay applied after the profile layer. */
  patchPath: z.string().min(1).optional(),
  expectedVersion: z.string().min(1).optional(),
  versionProbeMs: z.number().int().min(100).max(60000).default(10000),
});
export type DshRuntimeConfig = z.infer<typeof DshRuntimeConfigSchema>;

const VersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const safeEnvKeys = ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'COMSPEC', 'PATHEXT'] as const;

function baseEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of safeEnvKeys)
    if (process.env[key])
      env[key] = process.env[key];
  return Object.assign(env, extra);
}

/** Verifies only the declared runtime identity; it never reads credentials or the user's DSH home. */
export function inspectDshRuntime(raw: unknown) {
  const config = DshRuntimeConfigSchema.parse(raw);
  ensure(isAbsolute(config.executable) && isAbsolute(config.entry) && isAbsolute(config.dshHome), 'DSH_RUNTIME_PATH', 'DSH executable, entry and home must be absolute');
  ensure(basename(config.executable).toLowerCase() !== 'dsh.cmd' && !/\.(cmd|bat|ps1)$/i.test(config.executable), 'DSH_RUNTIME_SHELL', 'Shell launchers are not accepted');
  for (const path of [config.executable, config.entry]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    ensure(stat !== undefined && stat.isFile() && !stat.isSymbolicLink(), 'DSH_RUNTIME_ENTRY', 'Declared DSH runtime component must be a regular file');
  }
  if (config.patchPath) {
    ensure(isAbsolute(config.patchPath), 'DSH_RUNTIME_PATCH', 'DSH patch overlay must be absolute');
    const stat = lstatSync(config.patchPath, { throwIfNoEntry: false });
    ensure(stat !== undefined && stat.isFile() && !stat.isSymbolicLink(), 'DSH_RUNTIME_PATCH', 'DSH patch overlay must be a regular file');
  }
  const entryBytes = readFileSync(config.entry);
  ensure(entryBytes.length > 0 && entryBytes.length <= 32 * 1024 * 1024, 'DSH_RUNTIME_ENTRY', 'DSH entry size invalid');
  return {
    config,
    node: process.version,
    executable: config.executable,
    entry: config.entry,
    entrySha256: createHash('sha256').update(entryBytes).digest('hex'),
    dshHome: config.dshHome,
    profile: config.profile,
    permissionMode: config.permissionMode,
  };
}

/** Runs the declared CLI with a bounded, credential-free environment. */
export function probeDshVersion(raw: unknown): Promise<{ version: string; inventory: ReturnType<typeof inspectDshRuntime> }> {
  const inventory = inspectDshRuntime(raw);
  const { config } = inventory;
  if (config.expectedVersion)
    ensure(VersionPattern.test(config.expectedVersion), 'DSH_RUNTIME_VERSION', 'Expected version must be an exact semver');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(config.executable, [config.entry, '--version'], { env: baseEnv({ DSH_HOME: config.dshHome }), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => finish(() => { child.kill(); reject(new Error('DSH_VERSION_PROBE_TIMEOUT')); }), config.versionProbeMs);
    child.stdout.on('data', chunk => { if (Buffer.byteLength(stdout) < 4096) stdout += String(chunk); });
    child.stderr.on('data', () => { });
    child.on('error', () => finish(() => reject(new Error('DSH_VERSION_PROBE_SPAWN'))));
    child.on('exit', code => finish(() => {
      if (code !== 0)
        return reject(new Error('DSH_VERSION_PROBE_EXIT'));
      const version = stdout.trim().split(/\r?\n/)[0] ?? '';
      if (!VersionPattern.test(version))
        return reject(new Error('DSH_VERSION_PROBE_FORMAT'));
      if (config.expectedVersion && config.expectedVersion !== version)
        return reject(new Error('DSH_VERSION_MISMATCH'));
      resolvePromise({ version, inventory });
    }));
  });
}

/** Re-hash the actual overlay file before a real DSH process is allowed to load
 * it. Approval binds the original bytes, so a later replacement fails closed. */
export function verifyPatchIntegrity(path: string, expectedSha256: string): void {
  ensure(/^[a-f0-9]{64}$/.test(expectedSha256), 'DSH_RUNTIME_PATCH_HASH', 'Expected DSH patch hash is malformed');
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
  ensure(actual === expectedSha256, 'DSH_RUNTIME_PATCH_HASH', 'DSH patch overlay changed after approval; refusing to start');
}

/** Starts the official ACP profile over NDJSON stdio with stdout reserved for protocol frames.
 *
 * Two principal models are supported:
 *  - default: the DSH child inherits this Host's security principal (`spawn`);
 *  - `workerIdentity`: the child is created in a *different* Windows logon
 *    session by CreateProcessWithLogonW and the byte channel is re-established
 *    over loopback. `CreateProcessWithLogonW` cannot inherit Host handles, so an
 *    inherited-stdio shortcut would silently produce a dead peer.
 */
export async function createDshAcpPeer(raw: unknown, options: {
  cwd: string;
  patchPath?: string;
  expectedPatchSha256?: string;
  onSpawn?: (receipt: {pid:number;parent_pid:number;executable_path:string;evidence_level:'CONFIG_DECLARED'}) => void;
  credential?: { name: string; value: string };
  /** Declared, already-provisioned untrusted Worker principal. */
  workerIdentity?: unknown;
  /** Extra Worker environment (never Host secrets). */
  workerEnvironment?: Readonly<Record<string, string>>;
  workerHandshakeTimeoutMs?: number;
}): Promise<StdioJsonRpcPeer> {
  const { config } = inspectDshRuntime(raw);
  ensure(isAbsolute(options.cwd), 'DSH_RUNTIME_CWD', 'ACP workspace root must be absolute');
  const patch = options.patchPath ?? config.patchPath;
  if (patch) {
    ensure(isAbsolute(patch), 'DSH_RUNTIME_PATCH', 'DSH patch overlay must be absolute');
    const stat = lstatSync(patch, { throwIfNoEntry: false });
    ensure(stat !== undefined && stat.isFile() && !stat.isSymbolicLink(), 'DSH_RUNTIME_PATCH', 'DSH patch overlay must be a regular file');
    if (options.expectedPatchSha256 !== undefined) verifyPatchIntegrity(patch, options.expectedPatchSha256);
  } else if (options.expectedPatchSha256 !== undefined) {
    ensure(false, 'DSH_RUNTIME_PATCH_HASH', 'An approved patch hash requires an actual overlay file');
  }
  if (options.credential) {
    ensure(/^[A-Z_][A-Z0-9_]{0,63}$/.test(options.credential.name), 'DSH_CREDENTIAL_NAME', 'Credential environment name is invalid');
    ensure(options.credential.value.length > 0 && options.credential.value.length <= 4096 && !/[\0\r\n]/.test(options.credential.value), 'DSH_CREDENTIAL_VALUE', 'Credential value is malformed');
  }
  const args = [config.entry, '--profile', config.profile, ...(patch ? ['--patch', patch] : [])];
  const env: Record<string, string> = {
    DSH_HOME: config.dshHome,
    DSH_PERMISSION_MODE: config.permissionMode,
    ...(options.credential ? { [options.credential.name]: options.credential.value } : {}),
  };
  if (options.workerIdentity !== undefined) {
    const launched = await launchWorkerProcess(options.workerIdentity, {
      cwd: resolve(options.cwd),
      executable: config.executable,
      arguments: args,
      environment: { ...env, ...(options.workerEnvironment ?? {}) },
    });
    return new StdioJsonRpcPeer({
      executable: config.executable,
      args,
      cwd: resolve(options.cwd),
      transport: launched.transport,
      ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
    });
  }
  return new StdioJsonRpcPeer({
    executable: config.executable,
    args,
    cwd: resolve(options.cwd),
    env,
    ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
  });
}
