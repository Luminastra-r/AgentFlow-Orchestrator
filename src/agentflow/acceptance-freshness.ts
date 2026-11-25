import { execFileSync } from 'node:child_process';

/** The Git facts a Host records when it publishes an acceptance state. */
export interface RecordedIntegration {
  readonly state?: string;
  readonly integrationRoot?: string;
  readonly head?: string | null;
  readonly tree?: string | null;
  readonly formalStatus?: string;
}

export type AcceptanceFreshness = 'CURRENT' | 'STALE' | 'UNKNOWN' | 'NOT_APPLICABLE';

export interface AcceptanceAssessment {
  readonly recordedState: string | null;
  /** The state a reader may treat as current right now. */
  readonly currentState: string | null;
  readonly freshness: AcceptanceFreshness;
  readonly reasons: readonly string[];
}

const defaultGit = (root: string, args: readonly string[]): string =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim();

/** A status or report file is a point-in-time snapshot. Before it is shown as a
 * current READY, the recorded integration commit is compared with the repository
 * on disk: a later commit or an edited tracked file means the accepted source no
 * longer exists, so the snapshot is reported as STALE (or UNKNOWN when Git cannot
 * answer) instead of being presented as effective.
 *
 * This only re-reads Git facts. It does not establish a new acceptance, does not
 * fence the workspace and cannot upgrade a snapshot. */
export function assessAcceptanceFreshness(input: {
  readonly state?: string | null | undefined;
  readonly integration?: RecordedIntegration | null | undefined;
  readonly git?: ((root: string, args: readonly string[]) => string) | undefined;
}): AcceptanceAssessment {
  const recordedState = input.state ?? null;
  const notApplicable: AcceptanceAssessment = { recordedState, currentState: recordedState, freshness: 'NOT_APPLICABLE', reasons: ['no project acceptance is recorded'] };
  if (recordedState !== 'READY_FOR_HUMAN_ACCEPTANCE') return notApplicable;

  const integration = input.integration;
  if (!integration?.integrationRoot || !integration.head) {
    return { recordedState, currentState: 'READY_UNVERIFIED', freshness: 'UNKNOWN', reasons: ['the acceptance snapshot records no integration commit to re-check'] };
  }
  const git = input.git ?? defaultGit;
  try {
    const head = git(integration.integrationRoot, ['rev-parse', 'HEAD']);
    if (head !== integration.head)
      return { recordedState, currentState: 'READY_STALE', freshness: 'STALE', reasons: [`integration HEAD moved from ${integration.head} to ${head}`] };
    const dirty = git(integration.integrationRoot, ['status', '--porcelain', '--untracked-files=no']);
    if (dirty)
      return { recordedState, currentState: 'READY_STALE', freshness: 'STALE', reasons: [`tracked files changed after acceptance: ${dirty.split(/\r?\n/).filter(Boolean).slice(0, 5).join('; ')}`] };
    return { recordedState, currentState: 'READY_FOR_HUMAN_ACCEPTANCE', freshness: 'CURRENT', reasons: [] };
  } catch (error) {
    return {
      recordedState, currentState: 'READY_UNVERIFIED', freshness: 'UNKNOWN',
      reasons: [error instanceof Error ? `cannot verify the accepted source: ${error.message.slice(0, 160)}` : 'cannot verify the accepted source'],
    };
  }
}
