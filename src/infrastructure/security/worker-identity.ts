import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';

/** Declared identity of the untrusted Worker principal. Nothing is inferred:
 * every path is explicit, and the credential file is a DPAPI seal that only the
 * Operator profile can open. */
export const WorkerIdentitySchema = z.strictObject({
  user: z.string().min(1),
  domain: z.string().min(1).nullable().optional(),
  /** DPAPI(CurrentUser) sealed password, readable by the Operator only. */
  secretFile: z.string().min(1),
  /** Python 3 interpreter used to call CreateProcessWithLogonW. */
  python: z.string().min(1),
  /** Worker-side bridge staged in the Worker's own runtime tree. */
  bootstrap: z.string().min(1),
  /** Node executable the Worker is allowed to run. */
  nodeExe: z.string().min(1),
  /** Worker home; only this tree plus worktrees are writable by the Worker. */
  homeDir: z.string().min(1),
  jobsDir: z.string().min(1),
  launcher: z.string().min(1),
  /** Bounded wait for the Worker to connect back and authenticate. */
  handshakeTimeoutMs: z.number().int().min(1000).max(120000).optional(),
});
export type WorkerIdentity = z.infer<typeof WorkerIdentitySchema>;

export interface WorkerLaunchSpec {
  readonly cwd: string;
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

export interface WorkerTransport {
  readonly pid: number;
  readonly user: string;
  write(text: string): void;
  onData(listener: (chunk: Buffer) => void): void;
  onClose(listener: (info: { code: number | null; signal: string | null; reason: 'EXIT' | 'ERROR' | 'STREAM' | 'CLOSED' }) => void): void;
  kill(): void;
}

export interface WorkerLaunchResult {
  readonly transport: WorkerTransport;
  readonly workerPid: number;
  readonly authenticatedAt: string;
  close(): void;
}

const AUTH_LIMIT = 4096;

function writeJobFile(identity: WorkerIdentity, spec: WorkerLaunchSpec, host: string, port: number, token: string): { path: string; payload: Record<string, unknown> } {
  mkdirSync(identity.jobsDir, { recursive: true });
  const path = join(identity.jobsDir, `job-${randomUUID()}.json`);
  const payload = {
    host, port, token,
    cwd: spec.cwd, executable: spec.executable, arguments: [...spec.arguments],
    environment: { ...spec.environment },
    startupTimeoutMs: identity.handshakeTimeoutMs ?? 30000,
  };
  writeFileSync(path, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  return { path, payload };
}

/** Describes what the *Worker* must run: node + the bridge, pointed at the
 * handshake job. The launcher consumes this; the Worker only ever sees the
 * bridge and the one-time handshake file. */
function writeLauncherJob(identity: WorkerIdentity, bootstrapJobPath: string): string {
  mkdirSync(identity.jobsDir, { recursive: true });
  const path = join(identity.jobsDir, `launch-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify({
    user: identity.user,
    domain: identity.domain ?? null,
    secretFile: identity.secretFile,
    cwd: identity.homeDir,
    executable: identity.nodeExe,
    arguments: [identity.bootstrap, '--job', bootstrapJobPath],
    environment: {},
    logonFlags: 1,
    waitMs: 0,
  }), { encoding: 'utf8', mode: 0o600 });
  return path;
}

function invokeLauncher(identity: WorkerIdentity, bootstrapJobPath: string): Promise<{ pid: number }> {
  return new Promise((resolve, reject) => {
    const launcherJob = writeLauncherJob(identity, bootstrapJobPath);
    const child = spawn(identity.python, [identity.launcher, '--job', launcherJob], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < AUTH_LIMIT) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', () => { });
    child.on('error', error => reject(Object.assign(new Error(`WORKER_LAUNCHER_SPAWN: ${error.message}`), { code: 'WORKER_LAUNCHER_SPAWN' })));
    child.on('exit', () => {
      try { rmSync(launcherJob, { force: true }); } catch { /* the Worker host cleans up */ }
      let parsed: { ok?: boolean; pid?: number; message?: string; win32Error?: number };
      try { parsed = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '{}') as typeof parsed; }
      catch { reject(Object.assign(new Error('WORKER_LAUNCHER_OUTPUT: launcher did not return JSON'), { code: 'WORKER_LAUNCHER_OUTPUT' })); return; }
      if (!parsed.ok || typeof parsed.pid !== 'number') {
        reject(Object.assign(new Error(`WORKER_LAUNCH_FAILED: ${parsed.message ?? 'unknown'} (win32=${parsed.win32Error ?? 0})`), { code: 'WORKER_LAUNCH_FAILED' }));
        return;
      }
      resolve({ pid: parsed.pid });    });
  });
}

/** Starts one DSH process as the untrusted Worker principal and returns the
 * authenticated byte channel to it. The Host never gets the Worker password and
 * the Worker never gets a Host handle: the channel is a loopback socket the
 * Worker dials back after it has been created in the other logon session. */
export async function launchWorkerProcess(identityInput: unknown, spec: WorkerLaunchSpec): Promise<WorkerLaunchResult> {
  const identity = WorkerIdentitySchema.parse(identityInput);
  for (const path of [identity.secretFile, identity.bootstrap, identity.nodeExe, identity.launcher]) {
    ensure(isAbsolute(path), 'WORKER_IDENTITY_PATH', `Worker identity path must be absolute: ${path}`);
  }
  ensure(existsSync(identity.secretFile), 'WORKER_SECRET_MISSING', `Worker credential seal is missing: ${identity.secretFile}`);
  ensure(existsSync(identity.bootstrap), 'WORKER_BOOTSTRAP_MISSING', `Worker bootstrap is missing: ${identity.bootstrap}`);
  ensure(existsSync(identity.nodeExe), 'WORKER_NODE_MISSING', `Worker node executable is missing: ${identity.nodeExe}`);
  ensure(isAbsolute(spec.cwd), 'WORKER_SPEC_PATH', 'Worker cwd must be absolute');

  const token = randomBytes(32).toString('hex');
  const deadlineMs = Date.now() + (identity.handshakeTimeoutMs ?? 30000);

  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  ensure(address !== null && typeof address !== 'string', 'WORKER_LISTENER', 'Worker loopback listener has no port');
  const port = address.port;

  const job = writeJobFile(identity, spec, '127.0.0.1', port, token);

  let authenticated: Socket | null = null;
  const connection = new Promise<Socket>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('WORKER_HANDSHAKE_TIMEOUT: the Worker never connected back'), { code: 'WORKER_HANDSHAKE_TIMEOUT' })), Math.max(1000, deadlineMs - Date.now()));
    server.on('connection', (socket) => {
      socket.setNoDelay(true);
      let buffer = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > AUTH_LIMIT) { socket.destroy(); return; }
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) return;
        const line = buffer.subarray(0, newline).toString('utf8').trim();
        socket.removeListener('data', onData);
        if (line !== `AUTH ${token}`) {
          socket.write('REJECTED\n');
          socket.destroy();
          return;
        }
        clearTimeout(timer);
        socket.write('OK\n');
        resolve(socket);
      };
      socket.on('data', onData);
      socket.once('error', () => { /* a failed candidate must not abort the wait */ });
    });
    server.once('error', (error) => { clearTimeout(timer); reject(error); });
  });

  let workerPid = 0;
  try {
    const launched = await invokeLauncher(identity, job.path);
    workerPid = launched.pid;
    authenticated = await connection;
  }
  catch (error) {
    try { server.close(); } catch { /* already closed */ }
    try { rmSync(job.path, { force: true }); } catch { /* already consumed */ }
    throw error;
  }
  finally {
    try { rmSync(job.path, { force: true }); } catch { /* already consumed by the Worker */ }
  }

  const active = authenticated!;
  const dataListeners: ((chunk: Buffer) => void)[] = [];
  const closeListeners: ((info: { code: number | null; signal: string | null; reason: 'EXIT' | 'ERROR' | 'STREAM' | 'CLOSED' }) => void)[] = [];
  let closed = false;
  const fire = (reason: 'EXIT' | 'ERROR' | 'STREAM' | 'CLOSED') => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) { try { listener({ code: null, signal: null, reason }); } catch { /* durable state stays authoritative */ } }
  };
  active.on('data', (chunk: Buffer) => { for (const listener of dataListeners) listener(chunk); });
  active.on('error', () => fire('ERROR'));
  active.on('close', () => fire('CLOSED'));

  const transport: WorkerTransport = {
    pid: workerPid,
    user: identity.user,
    write(text: string) {
      if (closed) throw Object.assign(new Error('Worker channel is closed'), { code: 'WORKER_CHANNEL_CLOSED' });
      active.write(text);
    },
    onData(listener) { dataListeners.push(listener); },
    onClose(listener) { closeListeners.push(listener); },
    kill() { try { active.destroy(); } catch { /* already gone */ } fire('CLOSED'); },
  };

  return {
    transport,
    workerPid,
    authenticatedAt: new Date().toISOString(),
    close() {
      try { server.close(); } catch { /* already closed */ }
      transport.kill();
    },
  };
}
