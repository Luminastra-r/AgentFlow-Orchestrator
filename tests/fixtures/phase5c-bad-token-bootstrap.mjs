#!/usr/bin/env node
// Test double: a Worker bootstrap that deliberately presents the wrong token.
// It exists so the Host's rejection path can be proven without a real Worker
// account. It must never authenticate.
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';

const index = process.argv.indexOf('--job');
if (index < 0) process.exit(2);
let job;
try { job = JSON.parse(readFileSync(process.argv[index + 1], 'utf8')); }
catch { process.exit(2); }

setTimeout(() => process.exit(1), Number(job.startupTimeoutMs ?? 5000));
const socket = connect({ host: job.host, port: job.port });
socket.on('connect', () => {
  socket.write(`AUTH ${'0'.repeat(64)}\n`);
});
socket.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  if (text.startsWith('REJECTED')) process.exit(3);
  if (text.startsWith('OK')) process.exit(4);
});
socket.on('error', () => process.exit(5));
