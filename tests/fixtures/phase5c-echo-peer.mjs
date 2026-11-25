#!/usr/bin/env node
// Minimal NDJSON echo peer used as the "DSH" child in the Worker bridge test.
// It echoes every complete line it reads so the Host can assert that bytes really
// crossed the bridge in both directions.
process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); }
    catch { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse' } })}\n`); continue; }
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? null, result: { echo: parsed.method ?? null, params: parsed.params ?? null } })}\n`);
  }
});
process.stdin.on('end', () => process.exit(0));
