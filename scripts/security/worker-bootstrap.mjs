#!/usr/bin/env node
/**
 * Worker-side ACP bridge.
 *
 * Runs inside the *untrusted* Worker security principal. It has no knowledge of
 * AgentFlow: it connects back to the Host loopback listener, proves possession of
 * the one-time job token, starts exactly one DSH child and then splices bytes.
 *
 * Why a call-back instead of inherited stdio: CreateProcessWithLogonW cannot
 * inherit Host handles across logon sessions, so the ACP channel is re-established
 * over loopback TCP rather than pretending handle inheritance works.
 *
 * Usage: node worker-bootstrap.mjs --job <job.json>
 * job: { "host": "127.0.0.1", "port": 1234, "token": "...",
 *        "cwd": "...", "executable": "...", "arguments": [...], "environment": {...},
 *        "startupTimeoutMs": 30000 }
 */
import { spawn } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';

const jobIndex = process.argv.indexOf('--job');
if (jobIndex < 0) {
  process.stderr.write('WORKER_BOOTSTRAP_USAGE: --job <path> is required\n');
  process.exit(2);
}

let job;
try {
  job = JSON.parse(readFileSync(process.argv[jobIndex + 1], 'utf8'));
} catch (error) {
  process.stderr.write(`WORKER_BOOTSTRAP_JOB: ${error.message}\n`);
  process.exit(2);
}

// The job file carries a short-lived capability; it is single use.
try { unlinkSync(process.argv[jobIndex + 1]); } catch { /* already removed by the Host */ }

const handshakeLimit = 4096;
const socket = connect({ host: job.host, port: job.port, noDelay: true });
let phase = 'AUTH';
let buffered = Buffer.alloc(0);
let child = null;
let settled = false;

const fail = (code) => {
  if (settled) return;
  settled = true;
  try { process.stderr.write(`${code}\n`); } catch { /* stderr is not a trust channel */ }
  try { child?.kill(); } catch { /* already gone */ }
  try { socket.destroy(); } catch { /* already closed */ }
  process.exit(1);
};

const timer = setTimeout(() => fail('WORKER_BOOTSTRAP_HANDSHAKE_TIMEOUT'), Number(job.startupTimeoutMs ?? 30000));

socket.on('connect', () => { socket.write(`AUTH ${job.token}\n`); });
socket.on('error', () => fail('WORKER_BOOTSTRAP_SOCKET'));

socket.on('data', (chunk) => {
  if (phase === 'AUTH') {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > handshakeLimit) return fail('WORKER_BOOTSTRAP_HANDSHAKE_OVERRUN');
    const newline = buffered.indexOf(0x0a);
    if (newline < 0) return;
    const line = buffered.subarray(0, newline).toString('utf8').trim();
    const rest = buffered.subarray(newline + 1);
    if (line !== 'OK') return fail(`WORKER_BOOTSTRAP_REJECTED:${line.slice(0, 64)}`);
    phase = 'SPLICE';
    clearTimeout(timer);
    start(rest);
    return;
  }
  if (child?.stdin.writable) child.stdin.write(chunk);
});

socket.on('close', () => fail('WORKER_BOOTSTRAP_HOST_CLOSED'));

function start(initial) {
  child = spawn(job.executable, job.arguments ?? [], {
    cwd: job.cwd,
    env: job.environment ?? {},
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { if (socket.writable) socket.write(chunk); });
  // DSH diagnostics are intentionally dropped: stderr is not a protocol channel
  // and must never reach the Host's evidence or logs.
  child.stderr.on('data', () => { });
  child.on('error', () => fail('WORKER_BOOTSTRAP_SPAWN'));
  child.on('exit', () => {
    settled = true;
    try { socket.end(); } catch { /* already closed */ }
    process.exit(0);
  });
  if (initial.length && child.stdin.writable) child.stdin.write(initial);
}
