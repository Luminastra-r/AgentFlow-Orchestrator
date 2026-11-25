import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { LOCAL_TEST_CREDENTIAL_VALUE } from '../../src/domain/agents/provider-admission.js';

export interface MathBuilderRequest {
  readonly index: number;
  readonly time: string;
  readonly phase: 'truncated' | 'read' | 'edit' | 'final' | 'error';
  readonly cwd: string | null;
  readonly tool_result_count: number;
}

export interface MathBuilderProvider {
  readonly base_url: string;
  readonly requests: MathBuilderRequest[];
  close(): Promise<void>;
}

const OLD = '  // INTENTIONAL TASK BUG: subtraction instead of addition.\n  return left - right;';
const NEW = '  return left + right;';

function sse(res: ServerResponse, event: Record<string, unknown> & { type: string }) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function textBlocks(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) { for (const item of value) textBlocks(item, out); }
  else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') out.push(record.text);
    for (const [key, entry] of Object.entries(record)) if (key !== 'text') textBlocks(entry, out);
  }
  return out;
}

function resultCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + resultCount(item), 0);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (record.type === 'tool_result' ? 1 : 0) + Object.entries(record).reduce<number>((sum, [key, entry]) => sum + (key === 'type' ? 0 : resultCount(entry)), 0);
  }
  return 0;
}

function findCwd(texts: readonly string[]): string | null {
  for (const text of texts) {
    const match = /Current working directory:\s*"([^"]+)"/u.exec(text);
    if (match?.[1]) return match[1];
  }
  return null;
}

function start(res: ServerResponse, index: number, inputTokens: number) {
  sse(res, { type: 'message_start', message: { id: `msg_math_${index + 1}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } });
}

function tool(res: ServerResponse, index: number, name: string, id: string, input: unknown) {
  start(res, index, 200 + index * 10);
  sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } });
  sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
  sse(res, { type: 'content_block_stop', index: 0 });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } });
  sse(res, { type: 'message_stop' });
  res.end();
}

function final(res: ServerResponse, index: number, text: string) {
  start(res, index, 200 + index * 10);
  sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  sse(res, { type: 'content_block_stop', index: 0 });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
  sse(res, { type: 'message_stop' });
  res.end();
}

function truncated(res: ServerResponse, index: number, text: string) {
  start(res, index, 200 + index * 10);
  sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  sse(res, { type: 'content_block_stop', index: 0 });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 512 } });
  sse(res, { type: 'message_stop' });
  res.end();
}

/** Loopback Anthropic Messages fixture that drives a real DSH session through
 * the same read/edit/permission lifecycle the real model will use. With
 * `truncateFirstTurn` the first prompt deterministically ends at the provider
 * output limit (`stop_reason: max_tokens`) before any tool has run, so the
 * continuation capability is exercised instead of avoided. */
export function startMathBuilderProvider(options: { truncateFirstTurn?: boolean } = {}): Promise<MathBuilderProvider> {
  const requests: MathBuilderRequest[] = [];
  let truncatedOnce = false;
  let server: Server | null = null;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/anthropic/v1/messages') { res.writeHead(404); res.end(); return; }
    if (req.headers['x-api-key'] !== LOCAL_TEST_CREDENTIAL_VALUE) { res.writeHead(401); res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Local math fixture credential rejected' } })); return; }
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      let body: { messages?: unknown } = {};
      try { body = JSON.parse(raw) as { messages?: unknown }; } catch { /* malformed */ }
      const index = requests.length, texts = textBlocks(body.messages), cwd = findCwd(texts), count = resultCount(body.messages);
      const base = { index, time: new Date().toISOString(), cwd, tool_result_count: count };
      if (options.truncateFirstTurn && !truncatedOnce) {
        truncatedOnce = true;
        requests.push({ ...base, phase: 'truncated' });
        truncated(res, index, 'I will start by reading the task file to locate the defect');
        return;
      }
      if (!cwd) { requests.push({ ...base, phase: 'error' }); final(res, index, JSON.stringify({ error: 'working directory not observed' })); return; }
      const file = `${cwd.replace(/\\/g, '/').replace(/\/{2,}/g, '/')}/src/math.ts`;
      if (count === 0) {
        requests.push({ ...base, phase: 'read' });
        tool(res, index, 'read', `toolu_read_${index}`, { file_path: file });
        return;
      }
      if (count === 1) {
        requests.push({ ...base, phase: 'edit' });
        tool(res, index, 'edit', `toolu_edit_${index}`, { file_path: file, old_string: OLD, new_string: NEW, sandbox_permissions: 'workspace-write', justification: 'Fix the approved add() defect inside src/math.ts.' });
        return;
      }
      requests.push({ ...base, phase: 'final' });
      final(res, index, 'add() now returns the arithmetic sum; no other file was modified.');
    });
  };
  return new Promise((resolvePromise, reject) => {
    server = createServer(handler);
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server!.address();
      if (!address || typeof address === 'string') { server!.close(); reject(new Error('MATH_BUILDER_LISTEN')); return; }
      resolvePromise({
        base_url: `http://127.0.0.1:${address.port}/anthropic`,
        requests,
        close: () => new Promise<void>((done, fail) => server ? server.close(error => error ? fail(error) : done()) : done()),
      });
    });
  });
}

export function mathBuilderDigest(requests: readonly MathBuilderRequest[]): string {
  return createHash('sha256').update(JSON.stringify(requests)).digest('hex');
}
