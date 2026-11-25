import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Fixed Mini Task Manager sources. The formal fixed checks pin these strings. */
const ARTIFACT_SOURCES: Record<string, { name: string; source: string }> = {
  files: { name: 'model.cjs', source: "exports.add=(a,text)=>[...a,{text,done:false}];exports.complete=(a,i)=>a.map((x,n)=>n===i?{...x,done:true}:x);\n" },
  files2: { name: 'storage.cjs', source: "const fs=require('fs');exports.load=p=>fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):[];exports.save=(p,a)=>fs.writeFileSync(p,JSON.stringify(a));\n" },
  files3: { name: 'cli.cjs', source: "const m=require('./model.cjs'),s=require('./storage.cjs');const [p,c,v]=process.argv.slice(2);let a=s.load(p);if(c==='add'){a=m.add(a,v);s.save(p,a)}else if(c==='complete'){a=m.complete(a,Number(v));s.save(p,a)}else if(c==='list')console.log(JSON.stringify(a));else process.exit(2);\n" },
  files4: { name: 'test.cjs', source: "const assert=require('assert'),m=require('./model.cjs');assert.equal(m.complete(m.add([],'x'),0)[0].done,true);\n" },
  files5: { name: 'README.md', source: 'Run node cli.cjs DATA add TEXT, list, or complete INDEX.\n' },
};

export interface BuilderMetric {
  index: number;
  time: string;
  session_id: string | null;
  task_key: string | null;
  phase: 'tool' | 'final' | 'error';
  cwd: string | null;
  status: number;
}

export interface BuilderProvider {
  base_url: string;
  requests: BuilderMetric[];
  close(): Promise<void>;
}

function sse(res: ServerResponse, event: Record<string, unknown> & { type: string }) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function textBlocks(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value))
    for (const item of value)
      textBlocks(item, out);
  else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string')
      out.push(record.text);
    for (const [key, entry] of Object.entries(record))
      if (key !== 'text')
        textBlocks(entry, out);
  }
  return out;
}

function hasToolResult(value: unknown): boolean {
  if (Array.isArray(value))
    return value.some(hasToolResult);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return record.type === 'tool_result' || Object.values(record).some(hasToolResult);
  }
  return false;
}

function parseEnvelope(texts: readonly string[]): Record<string, unknown> | null {
  for (const text of texts) {
    const trimmed = text.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('agentflow-real-context-v1'))
      continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).protocol === 'agentflow-real-context-v1')
        return parsed as Record<string, unknown>;
    }
    catch { /* not the envelope */ }
  }
  return null;
}

function findCwd(texts: readonly string[]): string | null {
  for (const text of texts) {
    const match = /Current working directory:\s*"([^"]+)"/u.exec(text);
    if (match?.[1])
      return match[1];
  }
  return null;
}

function taskKeyOf(envelope: Record<string, unknown> | null, taskKeyByTaskId: Readonly<Record<string, string>>): string | null {
  if (!envelope)
    return null;
  const identity = envelope.identity as { task_id?: unknown } | undefined;
  if (identity && typeof identity.task_id === 'string') {
    const key = taskKeyByTaskId[identity.task_id];
    if (key)
      return key;
  }
  const dataOnly = envelope.data_only;
  if (Array.isArray(dataOnly)) {
    for (const item of dataOnly) {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        continue;
      const record = item as Record<string, unknown>, content = record.content as Record<string, unknown> | undefined, spec = content?.spec as Record<string, unknown> | undefined;
      if (record.source_type === 'TASK' && typeof spec?.key === 'string')
        return spec.key;
    }
  }
  return null;
}

function inputIdentity(envelope: Record<string, unknown> | null): { inputId: string; inputHash: string } {
  const fallback = { inputId: 'file-0', inputHash: 'a'.repeat(64) };
  if (!envelope)
    return fallback;
  let found: { inputId: string; inputHash: string } | null = null;
  const visit = (value: unknown) => {
    if (found || !value || typeof value !== 'object')
      return;
    if (Array.isArray(value)) {
      for (const item of value)
        visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    const manifest = record.inputManifest;
    if (Array.isArray(manifest) && manifest[0] && typeof manifest[0] === 'object') {
      const first = manifest[0] as Record<string, unknown>;
      if (typeof first.id === 'string' && typeof first.contentHash === 'string') {
        found = { inputId: first.id, inputHash: first.contentHash };
        return;
      }
    }
    for (const entry of Object.values(record))
      visit(entry);
  };
  visit(envelope);
  return found ?? fallback;
}

function serveWriteTool(res: ServerResponse, toolId: string, taskKey: string, content: string, index: number, inputTokens: number, outputTokens: number) {
  sse(res, { type: 'message_start', message: { id: `msg_local_${index + 1}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } });
  sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name: 'write', input: {} } });
  sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: `${taskKey}.json`, content, sandbox_permissions: 'workspace-write', justification: 'Create the approved task artifact inside this session workspace.' }) } });
  sse(res, { type: 'content_block_stop', index: 0 });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: outputTokens } });
  sse(res, { type: 'message_stop' });
  res.end();
}

function serveText(res: ServerResponse, text: string, index: number, inputTokens: number, outputTokens: number) {
  sse(res, { type: 'message_start', message: { id: `msg_local_${index + 1}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } });
  sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  sse(res, { type: 'content_block_stop', index: 0 });
  sse(res, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } });
  sse(res, { type: 'message_stop' });
  res.end();
}

/**
 * Dynamic loopback Anthropic Messages endpoint for real DSH Builder sessions.
 * It emits a real `write` tool call per builder invocation and only returns the
 * AgentFlow artifact declaration after DSH returns the tool result.
 */
export function startBuilderProvider(options: { taskKeyByTaskId: Readonly<Record<string, string>>; expectedApiKey: string; maxTokens?: number }): Promise<BuilderProvider> {
  const requests: BuilderMetric[] = [], attempts = new Map<string, number>(), pending = new Map<string, { taskKey: string; hash: string; uri: string }>();
  let server: Server | null = null;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/anthropic/v1/messages') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'Builder fixture path missing' } }));
      return;
    }
    if (req.headers['x-api-key'] !== options.expectedApiKey) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Builder fixture credential rejected' } }));
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      let body: { messages?: unknown; tools?: unknown } = {};
      try { body = JSON.parse(raw) as { messages?: unknown; tools?: unknown }; }
      catch { /* malformed */ }
      const texts = textBlocks(body.messages), envelope = parseEnvelope(texts), taskKey = taskKeyOf(envelope, options.taskKeyByTaskId), cwd = findCwd(texts);
      const sessionId = typeof req.headers['x-deepseek-harness-session-id'] === 'string' ? req.headers['x-deepseek-harness-session-id'] : null;
      const index = requests.length, final = hasToolResult(body.messages);
      const inputTokens = 200 + index * 10, outputTokens = 60;
      if (!taskKey || !ARTIFACT_SOURCES[taskKey]) {
        requests.push({ index, time: new Date().toISOString(), session_id: sessionId, task_key: taskKey, phase: 'error', cwd, status: 200 });
        serveText(res, JSON.stringify({ error: taskKey ? `unknown task ${taskKey}` : 'no AgentFlow task envelope observed' }), index, inputTokens, 10);
        return;
      }
      const key = `${sessionId ?? 'no-session'}/${taskKey}`;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-request-id': `local-builder-${index + 1}` });
      res.flushHeaders();
      if (final) {
        const remembered = pending.get(key);
        requests.push({ index, time: new Date().toISOString(), session_id: sessionId, task_key: taskKey, phase: 'final', cwd, status: 200 });
        if (!remembered || !cwd) {
          serveText(res, JSON.stringify({ error: 'artifact identity unavailable after tool result' }), index, inputTokens, 10);
          return;
        }
        serveText(res, JSON.stringify({ agentflowArtifacts: [{ uri: remembered.uri, sha256: remembered.hash }] }), index, inputTokens, outputTokens);
        return;
      }
      const attempt = (attempts.get(taskKey) ?? 0) + 1;
      attempts.set(taskKey, attempt);
      const identity = inputIdentity(envelope), source = ARTIFACT_SOURCES[taskKey];
      const content = JSON.stringify({ inputId: identity.inputId, inputHash: identity.inputHash, taskKey, ...source, output: attempt === 1 ? 'initial by real DSH local provider' : 'repaired by real DSH local provider' });
      const hash = createHash('sha256').update(Buffer.from(content)).digest('hex');
      if (!cwd) {
        requests.push({ index, time: new Date().toISOString(), session_id: sessionId, task_key: taskKey, phase: 'error', cwd, status: 200 });
        serveText(res, JSON.stringify({ error: 'working directory not observed' }), index, inputTokens, 10);
        return;
      }
      pending.set(key, { taskKey, hash, uri: pathToFileURL(join(cwd, `${taskKey}.json`)).href });
      requests.push({ index, time: new Date().toISOString(), session_id: sessionId, task_key: taskKey, phase: 'tool', cwd, status: 200 });
      serveWriteTool(res, `toolu_${taskKey}_${attempt}`, taskKey, content, index, inputTokens, outputTokens);
    });
  };
  return new Promise((resolvePromise, reject) => {
    server = createServer(handler);
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server!.address();
      if (!address || typeof address === 'string') {
        server!.close();
        reject(new Error('BUILDER_PROVIDER_LISTEN'));
        return;
      }
      resolvePromise({ base_url: `http://127.0.0.1:${address.port}/anthropic`, requests, close: () => new Promise<void>((done, fail) => server ? server.close(error => error ? fail(error) : done()) : done()) });
    });
  });
}

export interface GatewayMetric {
  index: number;
  time: string;
  role: string;
  task_key: string;
  status: number;
}

export interface GatewayProvider {
  base_url: string;
  requests: GatewayMetric[];
  close(): Promise<void>;
}

/** Deterministic PM/Planner/Reviewer Chat Completions endpoint for MODEL_GATEWAY roles. */
export function startGatewayProvider(options: { taskKeyByTaskId: Readonly<Record<string, string>>; reviewModeByTask?: Readonly<Record<string, string>> }): Promise<GatewayProvider> {
  const requests: GatewayMetric[] = [], reviewCounts = new Map<string, number>();
  let server: Server | null = null;
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') {
      res.writeHead(404); res.end();
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      let body: { model?: string; messages?: { content?: string }[] } = {};
      try { body = JSON.parse(raw) as { model?: string; messages?: { content?: string }[] }; }
      catch { /* malformed */ }
      const responseModel = typeof body.model === 'string' ? body.model : 'fake/model';
      const system = JSON.parse(body.messages?.[0]?.content ?? '{}') as { role_instructions?: { role_id?: string }; approved_task_constraints?: { task_id?: string } };
      const role = system.role_instructions?.role_id ?? 'unknown', taskId = String(system.approved_task_constraints?.task_id ?? ''), taskKey = options.taskKeyByTaskId[taskId] ?? '';
      const data = JSON.parse(body.messages?.[1]?.content ?? '{}') as { data_only?: { source_type?: string; content?: { evidence?: { evidenceType?: string; id?: string }; content?: { parent_result_set_id?: string | null; snapshot_digest?: string } } }[] };
      const sets = (data.data_only ?? []).filter(item => item.source_type === 'EVIDENCE' && item.content?.evidence?.evidenceType === 'ROLE_RESULT_SET');
      const mode = options.reviewModeByTask?.[taskKey] ?? 'pass';
      const round = role === 'reviewer' ? (reviewCounts.get(taskKey) ?? 0) + 1 : 0;
      if (role === 'reviewer')
        reviewCounts.set(taskKey, round);
      const set = round === 1 ? sets.find(item => item.content?.content?.parent_result_set_id === null) ?? sets[0] : sets.find(item => item.content?.content?.parent_result_set_id !== null) ?? sets.at(-1);
      const requestChanges = role === 'reviewer' && mode === 'changes_once' && round === 1 || mode === 'always_changes';
      const text = role === 'reviewer'
        ? JSON.stringify({ verdict: requestChanges ? 'REQUEST_CHANGES' : 'PASS', findings: requestChanges ? ['Repair required'] : [], result_set_id: set?.content?.evidence?.id, snapshot_digest: set?.content?.content?.snapshot_digest })
        : JSON.stringify({ advice: 'Within approved task only' });
      requests.push({ index: requests.length, time: new Date().toISOString(), role, task_key: taskKey, status: 200 });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: `gateway-${requests.length}`, model: responseModel, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 } } }));
    });
  };
  return new Promise((resolvePromise, reject) => {
    server = createServer(handler);
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const address = server!.address();
      if (!address || typeof address === 'string') {
        server!.close();
        reject(new Error('GATEWAY_PROVIDER_LISTEN'));
        return;
      }
      resolvePromise({ base_url: `http://127.0.0.1:${address.port}/v1`, requests, close: () => new Promise<void>((done, fail) => server ? server.close(error => error ? fail(error) : done()) : done()) });
    });
  });
}

export function maxConcurrencyByTask(requests: readonly BuilderMetric[]): number {
  const intervals = new Map<string, { start: number; end: number }>();
  for (const request of requests) {
    if (!request.task_key)
      continue;
    const time = Date.parse(request.time), current = intervals.get(request.task_key);
    intervals.set(request.task_key, { start: Math.min(current?.start ?? time, time), end: Math.max(current?.end ?? time, time) });
  }
  const ranges = [...intervals.values()].sort((a, b) => a.start - b.start);
  let max = 0;
  for (const range of ranges) {
    let count = 0;
    for (const other of ranges)
      if (other.start <= range.start && range.start <= other.end)
        count++;
    max = Math.max(max, count);
  }
  return max;
}
