import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { readDshNativeUsage } from '../../src/infrastructure/adapters/deepseek-harness/native-usage.js';

const sessionId = randomUUID();

function sessionLog(home: string, records: unknown[], compressed = false) {
  const dir = join(home, 'sessions', '--project--', sessionId);
  mkdirSync(dir, { recursive: true });
  const text = [JSON.stringify({ type: 'session', id: sessionId, version: 3, createdAt: 1, isSeeded: false, delegationDepth: 0 }), ...records.map(r => JSON.stringify(r))].join('\n') + '\n';
  const file = join(dir, compressed ? 'session.v3.jsonl.zstd' : 'session.v3.jsonl');
  writeFileSync(file, compressed ? zstdCompressSync(Buffer.from(text)) : text, 'utf8');
  return file;
}

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0, totalTokens?: number, reasoningTokens = 0) => ({
  inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, ...(totalTokens === undefined ? {} : { totalTokens }),
});

test('DSH native usage sums provider-reported assistant usage and maps cache traffic', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-usage-'));
  sessionLog(home, [
    { type: 'assistant/message', seq: 1, time: 1, data: { turn: 1, step: 1, message: {}, stream: [], usage: usage(10, 5, 2, 1, 15, 1) } },
    { type: 'assistant/attempt', seq: 2, time: 2, data: { turn: 1, step: 2, stream: [] } },
    { type: 'assistant/message', seq: 3, time: 3, data: { turn: 2, step: 1, message: {}, stream: [], usage: usage(20, 7, 3, 0, 27, 2) } },
  ]);
  const result = readDshNativeUsage({ dshHome: home, sessionId });
  assert.equal(result.status, 'DSH_RECORDED');
  assert.equal(result.events_with_usage, 2);
  assert.equal(result.attempts_without_usage, 1);
  assert.deepEqual(result.raw, { inputTokens: 30, outputTokens: 12, totalTokens: 42, cacheReadTokens: 5, cacheWriteTokens: 1, reasoningTokens: 3 });
  assert.deepEqual(result.usage, { inputTokens: 36, outputTokens: 12, cachedTokens: 5 });
  assert.equal(result.provider_request_id, null);
});

test('compressed DSH session logs are readable without treating them as a provider bill', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-usage-zstd-'));
  sessionLog(home, [{ type: 'assistant/message', seq: 1, time: 1, data: { turn: 1, step: 1, message: {}, stream: [], usage: usage(4, 2) } }], true);
  const result = readDshNativeUsage({ dshHome: home, sessionId });
  assert.equal(result.status, 'DSH_RECORDED');
  assert.equal(result.usage?.inputTokens, 4);
  assert.match(result.limitations.join(' '), /not a provider invoice/);
});

test('missing, malformed or foreign session logs stay UNKNOWN/UNREADABLE', () => {
  const home = mkdtempSync(join(tmpdir(), 'af-usage-bad-'));
  assert.equal(readDshNativeUsage({ dshHome: home, sessionId }).status, 'NOT_FOUND');
  const dir = join(home, 'sessions', '--project--', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.v3.jsonl'), '{bad json}\n', 'utf8');
  assert.equal(readDshNativeUsage({ dshHome: home, sessionId }).status, 'UNREADABLE');
});
