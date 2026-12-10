/** Token accounting as providers actually report it.
 *
 * Two shapes appear in practice for the same OpenAI-compatible endpoint:
 *   standard:   prompt_tokens / completion_tokens / total_tokens
 *   deepseek:   prompt_cache_hit_tokens + prompt_cache_miss_tokens (no prompt_tokens),
 *               cached accounted separately, total sometimes omitted
 *
 * The second shape is a *decomposition* of the prompt, not extra billable work. It is
 * accepted only when the parts add up; anything inconsistent still yields null so a
 * silently smaller bill stays impossible. */

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Top-level keys that account for tokens and must not be reported as "unexpected". */
export const ACCOUNTED_TOKEN_KEYS: ReadonlySet<string> = new Set([
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens',
  'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'prompt_cache_write_tokens',
  'cache_creation_input_tokens', 'cache_read_input_tokens', 'cached_tokens',
  'completion_thinking_tokens', 'reasoning_tokens',
]);

export interface StandardUsage {
  readonly input: number | null;
  readonly output: number | null;
  readonly total: number | null;
  readonly cached: number | null;
}

/** Reads `prompt_tokens`, `cached_tokens`, the cache-split prompt accounting, one
 * thought-count field, and their top-level totals. Explicitly malformed values stay
 * null rather than becoming zero. */
export function readStandardUsage(usage: Record<string, unknown>): StandardUsage {
  const promptDetails = obj(usage.prompt_tokens_details);
  const hit = num(usage.prompt_cache_hit_tokens);
  const miss = num(usage.prompt_cache_miss_tokens);
  const directInput = num(usage.prompt_tokens);
  const hitRaw = usage.prompt_cache_hit_tokens;
  const missRaw = usage.prompt_cache_miss_tokens;
  const inputMalformed = directInput === null && (hitRaw !== undefined || missRaw !== undefined)
    && (hitRaw !== undefined && hit === null || missRaw !== undefined && miss === null);
  const split = hit !== null && miss !== null ? hit + miss : null;
  // An endpoint that reports both must agree; disagreement is a broken bill, not a guess.
  const consistentSplit = directInput === null || split === null || directInput === split;
  const directCached = num(promptDetails.cached_tokens) ?? num(usage.cached_tokens) ?? hit;
  const cachedConsistent = hit === null || directCached === null || directCached === hit;
  const input = inputMalformed || !consistentSplit ? null : (directInput ?? split);
  const cached = inputMalformed || !consistentSplit || !cachedConsistent ? null : directCached;
  const output = num(usage.completion_tokens);
  const total = num(usage.total_tokens);
  return { input, output, total, cached };
}

/** A provider may omit `total_tokens`; it is then exactly input + output. A reported
 * total that disagrees with the parts is still refused. */
export function totalMatches(usage: StandardUsage): boolean {
  return usage.total === null || (usage.input !== null && usage.output !== null && usage.total === usage.input + usage.output);
}