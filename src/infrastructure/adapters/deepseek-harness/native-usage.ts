import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { z } from 'zod';
import { DshNativeUsageSchema, type DshNativeUsage } from '../../../domain/agents/provider-admission.js';
import { Text } from '../../../domain/models.js';

const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
});
const Event = z.object({ type: z.string(), seq: z.number().int().nonnegative().optional(), time: z.number().optional(), data: z.record(z.string(), z.json()).optional() }).passthrough();

function findSessionDir(sessionsRoot: string, sessionId: string): string | undefined {
  let projects: string[];
  try { projects = readdirSync(sessionsRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); }
  catch { return undefined; }
  for (const project of projects.slice(0, 500)) {
    const projectDir = join(sessionsRoot, project);
    let entries: string[];
    try { entries = readdirSync(projectDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); }
    catch { continue; }
    const found = entries.find(name => name === sessionId);
    if (found)
      return join(projectDir, found);
  }
  return undefined;
}

function selectLog(dir: string): string | undefined {
  let entries: string[];
  try { entries = readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name); }
  catch { return undefined; }
  const candidates = entries.flatMap(name => {
    const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(name);
    return match ? [{ name, version: Number(match[1] ?? 0), compressed: match[2] === '.zstd' }] : [];
  }).sort((a, b) => b.version - a.version || (a.compressed ? 1 : -1));
  return candidates[0] ? join(dir, candidates[0].name) : undefined;
}

/**
 * Per-request facts recovered from the same DSH-owned log. These are
 * observations, not a provider invoice: retries and child model steps remain
 * owned by DSH and are never inferred from AgentFlow dispatch seats.
 */
export const DshRequestEvidenceSchema = z.strictObject({
  status: z.enum(['DSH_RECORDED', 'NOT_FOUND', 'UNREADABLE', 'UNSUPPORTED_FORMAT']),
  source: z.literal('DSH_SESSION_LOG'),
  session_id: Text,
  file: Text.nullable(),
  request_attempts: z.number().int().nonnegative(),
  /** `LOGGED` when the DSH log records assistant/attempt; `INFERRED` from usage plus retry events otherwise. */
  attempt_source: z.enum(['LOGGED', 'INFERRED_USAGE_AND_RETRY']),
  usage_records: z.number().int().nonnegative(),
  retry_events: z.number().int().nonnegative(),
  retry_starts: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
  tool_results: z.number().int().nonnegative(),
  approval_asked: z.number().int().nonnegative(),
  approval_decided: z.number().int().nonnegative(),
  event_counts: z.record(z.string(), z.number().int().nonnegative()),
  provider_request_id: z.null(),
  limitations: z.array(Text),
  detail: Text,
});
export type DshRequestEvidence = z.infer<typeof DshRequestEvidenceSchema>;

export function readDshRequestEvidence(input: { dshHome: string; sessionId: string; maxBytes?: number }): DshRequestEvidence {
  const maxBytes = input.maxBytes ?? 64 * 1024 * 1024;
  const base = {
    source: 'DSH_SESSION_LOG' as const, session_id: input.sessionId, file: null, request_attempts: 0, attempt_source: 'INFERRED_USAGE_AND_RETRY' as const, usage_records: 0, retry_events: 0, retry_starts: 0,
    tool_calls: 0, tool_results: 0, approval_asked: 0, approval_decided: 0, event_counts: {} as Record<string, number>, provider_request_id: null as null,
    limitations: [
      'DSH owns provider retries and child model steps; AgentFlow dispatch seats are not provider request counts',
      'The session log has no provider request id and is not a provider invoice',
      'A request attempt without a usage record remains an attempt, not a zero-cost request',
    ], detail: '',
  };
  const dir = findSessionDir(join(input.dshHome, 'sessions'), input.sessionId);
  if (!dir)
    return DshRequestEvidenceSchema.parse({ ...base, status: 'NOT_FOUND', detail: 'No DSH session directory exists for this session id' });
  const file = selectLog(dir);
  if (!file)
    return DshRequestEvidenceSchema.parse({ ...base, status: 'NOT_FOUND', detail: 'No current JSONL session log exists for this session' });
  try {
    if (statSync(file).size > maxBytes)
      return DshRequestEvidenceSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: 'Session log exceeds the bounded read size' });
    const bytes = readFileSync(file), text = file.endsWith('.zstd') ? zstdDecompressSync(bytes).toString('utf8') : bytes.toString('utf8');
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length > 200000)
      return DshRequestEvidenceSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: 'Session log exceeds the bounded record count' });
    const counts: Record<string, number> = {};
    let attempts = 0, usageRecords = 0, retries = 0, retryStarts = 0, tools = 0, results = 0, asked = 0, decided = 0;
    for (const [index, line] of lines.entries()) {
      const record = Event.safeParse(JSON.parse(line) as unknown);
      if (!record.success)
        return DshRequestEvidenceSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: `Malformed session record at line ${index + 1}` });
      const type = record.data.type;
      if (index === 0) {
        if (type !== 'session' || typeof record.data.id !== 'string' || record.data.id !== input.sessionId)
          return DshRequestEvidenceSchema.parse({ ...base, file: basename(file), status: 'UNSUPPORTED_FORMAT', detail: 'Session header identity is missing or differs' });
        continue;
      }
      counts[type] = (counts[type] ?? 0) + 1;
      if (type === 'assistant/attempt')
        attempts++;
      else if (type === 'assistant/message')
        usageRecords += Usage.safeParse(record.data.data?.usage).success ? 1 : 0;
      else if (type === 'llm/retry')
        retries++;
      else if (type === 'llm/retry-started')
        retryStarts++;
      else if (type === 'tool/call')
        tools++;
      else if (type === 'tool/result')
        results++;
      else if (type === 'approval/asked')
        asked++;
      else if (type === 'approval/decided')
        decided++;
    }
    const loggedAttempts = attempts, requestAttempts = loggedAttempts > 0 ? loggedAttempts + retries : usageRecords + retries;
    return DshRequestEvidenceSchema.parse({
      ...base, status: 'DSH_RECORDED', file: basename(file),
      request_attempts: requestAttempts, attempt_source: loggedAttempts > 0 ? 'LOGGED' : 'INFERRED_USAGE_AND_RETRY',
      usage_records: usageRecords, retry_events: retries, retry_starts: retryStarts,
      tool_calls: tools, tool_results: results, approval_asked: asked, approval_decided: decided, event_counts: counts,
      detail: `Observed ${requestAttempts} request attempt(s) (${loggedAttempts > 0 ? 'logged' : 'inferred from usage and retry events'}), ${usageRecords} usage-bearing response(s), ${retries} retry event(s), ${tools} tool call(s), ${results} tool result(s)`,
      limitations: [
        ...base.limitations,
        ...(loggedAttempts === 0 ? ['This DSH version does not log assistant/attempt; attempts are inferred, so a failed request without a usage record may be undercounted'] : []),
      ],
    });
  }
  catch (error) {
    return DshRequestEvidenceSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: error instanceof Error ? error.message.slice(0, 300) : 'Native request evidence read failed' });
  }
}
export function readDshNativeUsage(input: { dshHome: string; sessionId: string; maxBytes?: number }): DshNativeUsage {
  const maxBytes = input.maxBytes ?? 64 * 1024 * 1024;
  const base = { source: 'DSH_SESSION_LOG' as const, session_id: input.sessionId, file: null, events_with_usage: 0, attempts_without_usage: 0, raw: null, usage: null, provider_request_id: null as null, limitations: [
    'Provider request ids are not written to the session log',
    'Retries or attempts without an assistant message may be missing from this sum',
    'This is DSH-recorded accounting, not a provider invoice or a settled AgentFlow Ledger entry',
  ], detail: '' };
  const sessionsRoot = join(input.dshHome, 'sessions');
  const dir = findSessionDir(sessionsRoot, input.sessionId);
  if (!dir)
    return DshNativeUsageSchema.parse({ ...base, status: 'NOT_FOUND', detail: 'No DSH session directory exists for this session id' });
  const file = selectLog(dir);
  if (!file)
    return DshNativeUsageSchema.parse({ ...base, status: 'NOT_FOUND', detail: 'No current JSONL session log exists for this session' });
  try {
    if (statSync(file).size > maxBytes)
      return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: 'Session log exceeds the bounded read size' });
    const bytes = readFileSync(file);
    const text = file.endsWith('.zstd') ? zstdDecompressSync(bytes).toString('utf8') : bytes.toString('utf8');
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length > 200000)
      return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: 'Session log exceeds the bounded record count' });
    let header: z.infer<typeof Event> | undefined, steps = 0, attempts = 0;
    let inputTokens = 0, outputTokens = 0, totalTokens = 0, hasTotal = true, cacheRead = 0, cacheWrite = 0, reasoning = 0;
    for (const [index, line] of lines.entries()) {
      const record = Event.safeParse(JSON.parse(line) as unknown);
      if (!record.success)
        return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: `Malformed session record at line ${index + 1}` });
      if (index === 0) {
        if (record.data.type !== 'session')
          return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNSUPPORTED_FORMAT', detail: 'First record is not a session header' });
        if (typeof record.data.id === 'string' && record.data.id !== input.sessionId)
          return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNSUPPORTED_FORMAT', detail: 'Session header identity differs from the requested session' });
        header = record.data;
        continue;
      }
      if (record.data.type === 'assistant/attempt') {
        attempts++;
        continue;
      }
      if (record.data.type !== 'assistant/message')
        continue;
      const usage = Usage.safeParse(record.data.data?.usage);
      if (!usage.success)
        continue;
      steps++;
      inputTokens += usage.data.inputTokens;
      outputTokens += usage.data.outputTokens;
      if (usage.data.totalTokens === undefined)
        hasTotal = false;
      else
        totalTokens += usage.data.totalTokens;
      cacheRead += usage.data.cacheReadTokens ?? 0;
      cacheWrite += usage.data.cacheWriteTokens ?? 0;
      reasoning += usage.data.reasoningTokens ?? 0;
    }
    if (!header)
      return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: 'Session header is missing' });
    const billedInput = inputTokens + cacheRead + cacheWrite;
    return DshNativeUsageSchema.parse({
      ...base, status: 'DSH_RECORDED', file: basename(file), events_with_usage: steps, attempts_without_usage: attempts,
      raw: { inputTokens, outputTokens, totalTokens: hasTotal ? totalTokens : null, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, reasoningTokens: reasoning },
      usage: { inputTokens: billedInput, outputTokens, cachedTokens: cacheRead },
      detail: steps ? `Recovered ${steps} provider-reported assistant usage record(s)` : 'Session log exists but contains no provider-reported usage record',
    });
  }
  catch (error) {
    return DshNativeUsageSchema.parse({ ...base, file: basename(file), status: 'UNREADABLE', detail: error instanceof Error ? error.message.slice(0, 300) : 'Native usage read failed' });
  }
}
