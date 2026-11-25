import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { ensure } from '../../domain/errors.js';

/** The identity that is allowed to sign plan approvals.
 *
 * It is read from the *actual* process token, never from a caller-supplied
 * string. A model, a config file or a forged `--approver` flag cannot change who
 * the Host believes the Operator is. */
export interface OperatorIdentity {
  readonly account: string;
  readonly sid: string;
  readonly domain: string | null;
}

const SID_PATTERN = /S-1-5-21-[0-9-]+/;

/** Absolute path on purpose: a POSIX `whoami` earlier on PATH (Git Bash, MSYS)
 * understands none of the /user switches and would silently produce no SID. */
function whoamiExecutable(): string {
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  return `${root}\\System32\\whoami.exe`;
}

/** Reads the current Windows logon identity. Fails closed on any other platform
 * or when the SID cannot be observed: an unverified operator must never be
 * treated as a trusted root. */
export function currentOperatorIdentity(): OperatorIdentity {
  ensure(process.platform === 'win32', 'OPERATOR_IDENTITY_PLATFORM', 'A verifiable Windows logon identity is required to sign approvals');
  let raw = '';
  try {
    raw = execFileSync(whoamiExecutable(), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  } catch (error) {
    ensure(false, 'OPERATOR_IDENTITY_UNAVAILABLE', `Current Windows identity could not be observed: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown'}`);
  }
  const match = raw.match(SID_PATTERN);
  ensure(match !== null, 'OPERATOR_IDENTITY_SID', 'Current process token did not expose a local account SID');
  const account = raw.split(',')[0]?.replace(/"/g, '').trim() ?? '';
  ensure(account.length > 0, 'OPERATOR_IDENTITY_ACCOUNT', 'Current Windows account name could not be observed');
  const [domain, name] = account.includes('\\') ? account.split('\\', 2) : [null, account];
  return { account: name!, sid: match[0], domain: domain ?? null };
}

/** Confirms a claimed identity matches the real token. Any mismatch is a
 * rejection, not a warning. */
export function assertOperatorIdentity(claimed: { readonly sid?: string; readonly account?: string }, actual: OperatorIdentity = currentOperatorIdentity()): OperatorIdentity {
  if (claimed.sid !== undefined) ensure(claimed.sid.toLowerCase() === actual.sid.toLowerCase(), 'OPERATOR_IDENTITY_MISMATCH', 'Claimed approver SID differs from the live process token');
  if (claimed.account !== undefined) ensure(claimed.account === actual.account, 'OPERATOR_IDENTITY_MISMATCH', 'Claimed approver account differs from the live process token');
  return actual;
}

/** File holding the HMAC key, sealed with DPAPI bound to the Operator profile. */
export const DEFAULT_OPERATOR_KEY_FILE = 'D:\\agentflow-worker\\secrets\\approval-signing-key.dpapi';

export function resolveOperatorKeyFile(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.AGENTFLOW_APPROVAL_KEY_FILE;
  ensure(file !== undefined && file.length > 0, 'APPROVAL_KEY_FILE_MISSING', 'AGENTFLOW_APPROVAL_KEY_FILE must point at the DPAPI-sealed approval key');
  ensure(existsSync(file), 'APPROVAL_KEY_FILE_MISSING', `Approval key file is missing: ${file}`);
  return file;
}
