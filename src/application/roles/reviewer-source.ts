import type { ReviewerSource } from './result-sets.js';

/** A provider origin is only "real" when it leaves the machine. Loopback (a
 * deterministic local fixture) and unknown origins must never be able to satisfy
 * a production review requirement. */
export function classifyReviewerOrigin(origin: string | null | undefined): ReviewerSource {
  if (origin === null || origin === undefined || origin.length === 0) return 'REVIEWER_UNKNOWN';
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
    return loopback ? 'LOCAL_DETERMINISTIC_FIXTURE' : 'REAL_INDEPENDENT_REVIEWER';
  } catch { return 'REVIEWER_UNKNOWN'; }
}

export interface ReviewerProviderLike {
  readonly id: string;
  securityContext?(): { readonly origin?: string | null } | null | undefined;
}

/** Derives provenance from the *actual* provider object, never from model text
 * or a role name. A missing provider is `REVIEWER_UNAVAILABLE`, not unknown. */
export function classifyReviewerProvider(providers: readonly ReviewerProviderLike[], providerId: string): ReviewerSource {
  const provider = providers.find(item => item.id === providerId);
  if (!provider) return 'REVIEWER_UNAVAILABLE';
  let context: { readonly origin?: string | null } | null | undefined;
  try { context = provider.securityContext?.(); }
  catch { return 'REVIEWER_UNKNOWN'; }
  if (context === null || context === undefined) return 'REVIEWER_UNKNOWN';
  return classifyReviewerOrigin(context.origin);
}

/** Only this source may satisfy production review trust. */
export function satisfiesProductionReview(source: ReviewerSource | undefined): boolean {
  return source === 'REAL_INDEPENDENT_REVIEWER';
}
