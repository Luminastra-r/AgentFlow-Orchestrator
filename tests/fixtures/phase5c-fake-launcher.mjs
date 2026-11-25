#!/usr/bin/env node
// Test double for `scripts/security/worker-launch.py`.
//
// It performs the exact contract the real launcher performs (read the job,
// start the declared child, report its pid as JSON) but without
// CreateProcessWithLogonW. This lets the Host-side handshake, token check and
// byte bridge be verified on a machine where no Worker account is provisioned.
//
// Usage: node phase5c-fake-launcher.mjs --job <launcher-job.json>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const index = process.argv.indexOf('--job');
if (index < 0) { console.log(JSON.stringify({ ok: false, message: 'USAGE' })); process.exit(2); }
let job;
try { job = JSON.parse(readFileSync(process.argv[index + 1], 'utf8')); }
catch (error) { console.log(JSON.stringify({ ok: false, message: `JOB_READ: ${error.message}` })); process.exit(2); }

// The real launcher refuses to start without a readable DPAPI seal. Mirroring
// that here keeps the "secret file is required" contract under test.
try { readFileSync(job.secretFile, 'utf8'); }
catch { console.log(JSON.stringify({ ok: false, message: 'SECRET_UNREADABLE', win32Error: 0 })); process.exit(1); }

const child = spawn(job.executable, job.arguments ?? [], {
  cwd: job.cwd,
  env: { ...process.env, ...(job.environment ?? {}) },
  stdio: 'ignore',
  windowsHide: true,
  detached: true,
});
child.unref();
console.log(JSON.stringify({ ok: true, pid: child.pid, user: job.user }));
process.exit(0);
