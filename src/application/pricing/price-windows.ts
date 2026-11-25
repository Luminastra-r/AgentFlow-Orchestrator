import { z } from 'zod';
import { Hash, Id, Key, Revision, Text, Utc } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import { Units, type PricingSnapshot, type Usage } from '../../domain/execution/models.js';
import type { BudgetService } from '../execution/budget.js';
import type { ExecutionKernel } from '../execution/kernel.js';

const TimeOfDay = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]|^24:00$/, 'Time must be HH:mm or 24:00');
export const PriceWindowSchema = z.strictObject({
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  start: TimeOfDay,
  end: TimeOfDay,
});
export type PriceWindow = z.infer<typeof PriceWindowSchema>;
export const PriceRateSchema = z.strictObject({ cacheHit: Units, cacheMiss: Units, output: Units });
export type PriceRate = z.infer<typeof PriceRateSchema>;
/** Rates are integer currency units per 1,000,000 tokens, using
 * unitsPerCurrency as the currency precision. A decimal USD/1M rate such as
 * 0.150 is represented as 150000 with unitsPerCurrency = 1,000,000. */
export const PriceWindowPolicyInputSchema = z.strictObject({
  policyId: Key, providerId: Text, modelId: Text, pricingSnapshotId: Id,
  sourceReference: Text, verifiedAt: Utc, effectiveFrom: Utc, effectiveUntil: Utc,
  timezone: Text, peakWindows: z.array(PriceWindowSchema).min(1),
  discountWindows: z.array(PriceWindowSchema).optional(),
  holidayCalendarReference: Text.nullable(), holidayDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(500),
  verificationStatus: z.enum(['VERIFIED', 'UNVERIFIED']),
  currency: z.string().regex(/^[A-Z]{3}$/), unitsPerCurrency: Revision,
  priceUnit: z.literal('PER_MILLION_TOKENS'),
  rates: z.strictObject({ peak: PriceRateSchema, offPeak: PriceRateSchema }),
});
export type PriceWindowPolicyInput = z.infer<typeof PriceWindowPolicyInputSchema>;
export const PriceWindowPolicySchema = PriceWindowPolicyInputSchema.extend({ policyHash: Hash });
export type PriceWindowPolicy = z.infer<typeof PriceWindowPolicySchema>;
export type PriceTier = 'PEAK' | 'OFF_PEAK' | 'UNKNOWN';
export interface PolicyTier { readonly tier: PriceTier; readonly reason: string; readonly holidayKnown: boolean }
export interface PolicySegment { readonly tier: PriceTier; readonly start: string; readonly end: string }
const WEEKDAY: Readonly<Record<string, number>> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
function minutesOf(value: string): number { return value === '24:00' ? 1440 : Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5)); }
function formatDate(year: number, month: number, day: number): string { return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; }
interface LocalParts { readonly date: string; readonly weekday: number; readonly minutes: number }
function parseLocalDate(date: string): { year: number; month: number; day: number } {
  const [year, month, day] = date.split('-').map(Number);
  ensure(year !== undefined && year > 1970 && month !== undefined && month >= 1 && month <= 12 && day !== undefined && day >= 1 && day <= 31, 'PRICE_WINDOW_DATE', 'Invalid policy date');
  return { year, month, day };
}
function addCalendarDays(date: string, days: number): string {
  const parsed = parseLocalDate(date), shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  return formatDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}
function localParts(ms: number, timezone: string): LocalParts {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const parts = format.formatToParts(new Date(ms)), values = new Map(parts.map(part => [part.type, part.value]));
  const year = Number(values.get('year')), month = Number(values.get('month')), day = Number(values.get('day'));
  const hour = Number(values.get('hour')), minute = Number(values.get('minute')), weekday = WEEKDAY[values.get('weekday') ?? ''] ?? 0;
  ensure(Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day) && Number.isInteger(hour) && Number.isInteger(minute) && weekday > 0, 'PRICE_WINDOW_TIMEZONE', 'Timezone cannot be interpreted');
  return { date: formatDate(year, month, day), weekday, minutes: hour * 60 + minute };
}
/** Converts a local civil date/time to a UTC instant using iterative zone
 * correction. Tests use UTC; the algorithm also handles normal IANA offsets. */
export function zonedTimeToUtc(date: string, minutes: number, timezone: string): number {
  ensure(minutes >= 0 && minutes <= 1440, 'PRICE_WINDOW_TIME', 'Minutes outside a calendar day');
  const parsed = parseLocalDate(date), target = Date.UTC(parsed.year, parsed.month - 1, parsed.day, Math.floor(minutes / 60), minutes % 60);
  let guess = target;
  for (let iteration = 0; iteration < 3; iteration++) {
    const parts = localParts(guess, timezone), asUtc = Date.UTC(Number(parts.date.slice(0, 4)), Number(parts.date.slice(5, 7)) - 1, Number(parts.date.slice(8, 10)), Math.floor(parts.minutes / 60), parts.minutes % 60);
    const difference = asUtc - guess;
    if (difference === 0) break;
    guess -= difference;
  }
  return guess;
}
export function utcIso(ms: number): string { return new Date(ms).toISOString(); }
export function timezoneValid(timezone: string): boolean { try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date()); return true; } catch { return false; } }
function weekdayOf(date: string): number { const parsed = parseLocalDate(date), day = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay(); return day === 0 ? 7 : day; }
/** Returns the local date that owns this window occurrence, or null. A window
 * starting before midnight and ending after it is owned by the previous day for
 * its early-morning tail. */
function windowOwnerDate(window: PriceWindow, local: LocalParts): string | null {
  const start = minutesOf(window.start), end = minutesOf(window.end);
  if (start < end) return window.weekdays.includes(local.weekday) && local.minutes >= start && local.minutes < end ? local.date : null;
  if (local.minutes >= start) return window.weekdays.includes(local.weekday) ? local.date : null;
  if (local.minutes < end) { const previous = addCalendarDays(local.date, -1); return window.weekdays.includes(weekdayOf(previous)) ? previous : null; }
  return null;
}
function holidayKnown(policy: PriceWindowPolicyInput): boolean { return policy.holidayCalendarReference !== null && policy.holidayCalendarReference.trim().length > 0; }
export function evaluateTier(policy: PriceWindowPolicyInput, atMs: number): PolicyTier {
  const local = localParts(atMs, policy.timezone);
  const peakOwners = policy.peakWindows.map(window => windowOwnerDate(window, local)).filter((owner): owner is string => owner !== null);
  const activePeakOwners = peakOwners.filter(owner => !policy.holidayDates.includes(owner));
  const holidayPeak = peakOwners.length > 0 && activePeakOwners.length === 0;
  if (activePeakOwners.length) {
    if (!holidayKnown(policy)) return { tier: 'UNKNOWN', reason: 'HOLIDAY_CALENDAR_UNAVAILABLE_INSIDE_PEAK', holidayKnown: false };
    return { tier: 'PEAK', reason: 'PEAK_WINDOW', holidayKnown: true };
  }
  const discountOwners = (policy.discountWindows ?? []).map(window => windowOwnerDate(window, local)).filter((owner): owner is string => owner !== null);
  if (policy.discountWindows?.length && !discountOwners.length && !holidayPeak) return { tier: 'PEAK', reason: 'OUTSIDE_APPROVED_DISCOUNT_WINDOWS', holidayKnown: holidayKnown(policy) };
  return { tier: 'OFF_PEAK', reason: holidayPeak ? 'HOLIDAY_EXCLUDED_FROM_PEAK' : 'OUTSIDE_PEAK_WINDOWS', holidayKnown: holidayKnown(policy) };
}
function policyTransitions(policy: PriceWindowPolicyInput, fromMs: number, days = 16): number[] {
  const local = localParts(fromMs, policy.timezone), values: number[] = [];
  for (let offset = -1; offset <= days; offset++) {
    const date = addCalendarDays(local.date, offset), weekday = weekdayOf(date);
    values.push(zonedTimeToUtc(date, 0, policy.timezone));
    if (policy.holidayDates.includes(date)) continue;
    const add = (window: PriceWindow) => {
      if (!window.weekdays.includes(weekday)) return;
      const start = minutesOf(window.start), end = minutesOf(window.end);
      values.push(zonedTimeToUtc(date, start, policy.timezone));
      values.push(end > start ? zonedTimeToUtc(date, end, policy.timezone) : zonedTimeToUtc(addCalendarDays(date, 1), end, policy.timezone));
    };
    for (const window of policy.peakWindows) add(window);
    for (const window of policy.discountWindows ?? []) add(window);
  }
  return [...new Set(values)].sort((a, b) => a - b);
}
export function currentSegment(policy: PriceWindowPolicyInput, atMs: number): PolicySegment {
  const transitions = policyTransitions(policy, atMs), before = transitions.filter(value => value <= atMs).at(-1), after = transitions.find(value => value > atMs);
  const start = before ?? atMs, end = after ?? atMs + 3600000, tier = evaluateTier(policy, atMs).tier;
  return { tier, start: utcIso(start), end: utcIso(end) };
}
/** Earliest instant after `afterMs` at which the policy is provably off-peak.
 * Returns null when the next 14 days contain no provable discount window. */
export function nextOffPeak(policy: PriceWindowPolicyInput, afterMs: number): string | null {
  if (evaluateTier(policy, afterMs).tier === 'OFF_PEAK') return utcIso(afterMs);
  const transitions = policyTransitions(policy, afterMs).filter(value => value > afterMs);
  for (const transition of transitions) {
    const probe = transition + 1;
    if (evaluateTier(policy, probe).tier === 'OFF_PEAK') return utcIso(transition);
  }
  return null;
}
export function nextTransition(policy: PriceWindowPolicyInput, afterMs: number): string | null {
  return policyTransitions(policy, afterMs).find(value => value > afterMs) ? utcIso(policyTransitions(policy, afterMs).find(value => value > afterMs)!) : null;
}
export function ratesFor(policy: PriceWindowPolicyInput, tier: PriceTier): PriceRate { return tier === 'OFF_PEAK' ? policy.rates.offPeak : policy.rates.peak; }
export function estimateUnits(policy: PriceWindowPolicyInput, tier: PriceTier, usage: Usage): number {
  const rates = ratesFor(policy, tier), cost = BigInt(usage.inputTokens - usage.cachedTokens) * BigInt(rates.cacheMiss) + BigInt(usage.cachedTokens) * BigInt(rates.cacheHit) + BigInt(usage.outputTokens) * BigInt(rates.output);
  const units = (cost + 999999n) / 1000000n;
  ensure(units >= 0n && units <= BigInt(Number.MAX_SAFE_INTEGER), 'PRICE_WINDOW_ESTIMATE', 'Estimated cost is outside safe range');
  return Number(units);
}

/** Trusted price-window policy service. Policies are imported by the Host; the
 * LLM cannot create or modify them. Rates are derived into ordinary
 * PricingSnapshots per window segment, so the existing Gateway/Budget/Ledger
 * billing path remains the only cost path. */
export class PriceWindowService {
  constructor(private readonly deps: { readonly kernel: ExecutionKernel; readonly budget: BudgetService }) { }
  commit(input: PriceWindowPolicyInput): PriceWindowPolicy {
    const parsed = PriceWindowPolicyInputSchema.parse(input);
    ensure(timezoneValid(parsed.timezone), 'PRICE_WINDOW_TIMEZONE', 'Policy timezone is not a valid IANA zone');
    ensure(Date.parse(parsed.effectiveFrom) < Date.parse(parsed.effectiveUntil), 'PRICE_WINDOW_EFFECTIVE', 'Policy effective range is empty');
    ensure(Date.parse(parsed.verifiedAt) >= Date.parse(parsed.effectiveFrom) && Date.parse(parsed.verifiedAt) < Date.parse(parsed.effectiveUntil), 'PRICE_WINDOW_VERIFIED', 'Verification time must fall inside the effective range');
    for (const window of [...parsed.peakWindows, ...(parsed.discountWindows ?? [])]) ensure(minutesOf(window.start) !== minutesOf(window.end), 'PRICE_WINDOW_RANGE', 'Window start and end must differ; a later start denotes a cross-midnight window');
    const source = this.deps.kernel.store.atomic(tx => tx.get('pricing_snapshots', parsed.pricingSnapshotId));
    ensure(source.provider === parsed.providerId && source.modelId === parsed.modelId, 'PRICE_WINDOW_SOURCE', 'Policy source snapshot belongs to another provider/model');
    ensure(source.verification === 'VERIFIED', 'PRICE_WINDOW_SOURCE', 'Policy source snapshot is not verified');
    ensure(Date.parse(parsed.effectiveUntil) <= (!source.effectiveTo ? Number.POSITIVE_INFINITY : Date.parse(source.effectiveTo)), 'PRICE_WINDOW_SOURCE', 'Policy outlives its verified source snapshot');
    const plain = JSON.parse(JSON.stringify(parsed)) as PriceWindowPolicyInput;
    const policyHash = this.deps.kernel.runtime.hash(plain), policy = PriceWindowPolicySchema.parse({ ...plain, policyHash });
    const key = `auto/price-window-policy/${parsed.policyId}`;
    const existing = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(key));
    if (existing) {
      const prior = PriceWindowPolicySchema.parse(existing.result);
      ensure(prior.policyHash === policyHash, 'PRICE_WINDOW_POLICY_CONFLICT', 'A policy with this id has different content; use a new version id');
      return prior;
    }
    return this.deps.kernel.command('price-window-policy', key, { policyId: parsed.policyId, policyHash }, PriceWindowPolicySchema, () => policy);
  }
  get(policyId: string): PriceWindowPolicy | null {
    const row = this.deps.kernel.store.atomic(tx => tx.repositories.receipts.get(`auto/price-window-policy/${Key.parse(policyId)}`));
    return row ? PriceWindowPolicySchema.parse(row.result) : null;
  }
  /** True only when the policy, its source snapshot and the local calendar are
   * all trustworthy at this instant. */
  fresh(policy: PriceWindowPolicy, atMs: number): boolean {
    if (policy.verificationStatus !== 'VERIFIED') return false;
    if (atMs < Date.parse(policy.effectiveFrom) || atMs >= Date.parse(policy.effectiveUntil)) return false;
    try {
      const source = this.deps.kernel.store.atomic(tx => tx.get('pricing_snapshots', policy.pricingSnapshotId));
      return source.verification === 'VERIFIED' && (!source.effectiveTo || Date.parse(source.effectiveTo) > atMs);
    } catch { return false; }
  }
  /** Materializes the current segment as a normal PricingSnapshot. This is a
   * trusted derivative of the verified policy, not a new price registry. */
  ensureSnapshot(policy: PriceWindowPolicy, atMs: number): PricingSnapshot | null {
    if (!this.fresh(policy, atMs)) return null;
    const segment = currentSegment(policy, atMs), tier = evaluateTier(policy, atMs).tier;
    if (tier === 'UNKNOWN') return null;
    const effectiveAt = Math.max(Date.parse(segment.start), Date.parse(policy.effectiveFrom));
    const effectiveTo = Math.min(Date.parse(segment.end), Date.parse(policy.effectiveUntil));
    if (!(effectiveAt <= atMs) || !(effectiveTo > effectiveAt)) return null;
    const rates = ratesFor(policy, tier);
    const source = this.deps.kernel.store.atomic(tx => tx.get('pricing_snapshots', policy.pricingSnapshotId));
    try {
      return this.deps.budget.createPricing({
        provider: policy.providerId, modelId: policy.modelId, currency: policy.currency, unitsPerCurrency: policy.unitsPerCurrency,
        inputPrice: rates.cacheMiss, outputPrice: rates.output, cachedInputPrice: rates.cacheHit, tokensPerPriceUnit: 1000000,
        effectiveAt: utcIso(effectiveAt), effectiveTo: utcIso(effectiveTo), pricingVersion: `window:${policy.policyHash.slice(0, 16)}:${tier}`,
        pricingProfileId: source.pricingProfileId ?? source.pricingVersion, pricingSource: policy.sourceReference, verification: 'VERIFIED',
      }, `auto/price-window-snapshot/${policy.policyHash}/${tier}/${effectiveAt}`);
    } catch { return null; }
  }
}
