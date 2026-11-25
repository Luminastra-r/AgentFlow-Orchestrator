import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

/** A trusted OS boundary proof produced by a real sandbox token probe.
 * `isolation.confirmed` in a Host config is advisory only and never sufficient. */
export const BoundaryProofSchema = z.object({
  verified: z.literal(true),
  user: z.string().min(1),
  userSid: z.string().min(1).optional(),
  /** The security principal the probe actually ran as. `SEPARATED_PRINCIPAL`
   * means Host and Worker are different Windows identities, which is the only
   * model where "Worker cannot read the Host source" is an OS fact. */
  principalModel: z.enum(['SHARED_PRINCIPAL', 'SEPARATED_PRINCIPAL']).optional(),
  workerSid: z.string().min(1).optional(),
  hostProjectPath: z.string().min(1).optional(),
  runtimeRoot: z.string().min(1).optional(),
  observedAt: z.string().min(1),
  expiresAt: z.string().min(1).optional(),
  checks: z.record(z.string(), z.string()),
  probeScriptSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  policyVersion: z.number().int().positive().optional(),
  residualRisks: z.array(z.string()).optional(),
  detail: z.string().optional(),
}).passthrough();
export type BoundaryProof = z.infer<typeof BoundaryProofSchema>;

export interface BoundaryProofOptions {
  readonly now?: string;
  readonly maxAgeMs?: number;
  readonly expectedUserSid?: string;
  readonly expectedPrincipalModel?: 'SHARED_PRINCIPAL' | 'SEPARATED_PRINCIPAL';
  readonly expectedWorkerSid?: string;
  readonly hostProjectPath?: string;
  readonly runtimeRoot?: string;
  readonly probeScriptSha256?: string;
}

export type BoundaryProofFailureCode =
  | 'BOUNDARY_PROOF_MISSING'
  | 'BOUNDARY_PROOF_INVALID'
  | 'BOUNDARY_PROOF_FUTURE'
  | 'BOUNDARY_PROOF_EXPIRED'
  | 'BOUNDARY_IDENTITY_MISMATCH'
  | 'BOUNDARY_PATH_MISMATCH'
  | 'BOUNDARY_PROBE_MISMATCH'
  | 'BOUNDARY_HOST_READ_DENIED'
  | 'BOUNDARY_WRITE_NOT_DENIED'
  | 'BOUNDARY_DELETE_NOT_DENIED'
  | 'BOUNDARY_ACL_NOT_DENIED'
  | 'BOUNDARY_DENY_MISSING'
  | 'BOUNDARY_RUNTIME_NOT_ALLOWED'
  | 'BOUNDARY_NODE_NOT_ALLOWED'
  | 'BOUNDARY_PRINCIPAL_NOT_SEPARATED'
  | 'BOUNDARY_WORKER_PRINCIPAL_MISMATCH'
  | 'BOUNDARY_WORKER_CAN_READ_HOST';

export type BoundaryProofResult =
  | { readonly ok: true; readonly proof: BoundaryProof }
  | { readonly ok: false; readonly code: BoundaryProofFailureCode; readonly reason: string };

const DENY_PREFIX = 'deny';
const ALLOW_PREFIX = 'allow';

function normPath(value: string): string {
  return value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** Verifies the exact facts this project needs before a real DSH Builder may start.
 * A proof that only says `verified: true` or `isolation.confirmed: true` is rejected. */
export function verifyBoundaryProof(raw: unknown, options: BoundaryProofOptions = {}): BoundaryProofResult {
  if (raw === null || raw === undefined) return { ok: false, code: 'BOUNDARY_PROOF_MISSING', reason: 'Boundary proof is missing' };
  const parsed = BoundaryProofSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: 'BOUNDARY_PROOF_INVALID', reason: `Boundary proof schema is invalid: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300)}` };
  const proof = parsed.data;
  const now = Date.parse(options.now ?? new Date().toISOString());
  const observed = Date.parse(proof.observedAt);
  if (!Number.isFinite(now) || !Number.isFinite(observed)) return { ok: false, code: 'BOUNDARY_PROOF_INVALID', reason: 'Boundary proof timestamps are invalid' };
  if (observed > now + 5 * 60_000) return { ok: false, code: 'BOUNDARY_PROOF_FUTURE', reason: 'Boundary proof observation time is in the future' };
  const maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60_000;
  if (now - observed > maxAgeMs) return { ok: false, code: 'BOUNDARY_PROOF_EXPIRED', reason: `Boundary proof is older than ${maxAgeMs}ms` };
  if (proof.expiresAt !== undefined) {
    const expires = Date.parse(proof.expiresAt);
    if (!Number.isFinite(expires) || expires <= now) return { ok: false, code: 'BOUNDARY_PROOF_EXPIRED', reason: 'Boundary proof has expired' };
  }
  if (options.expectedUserSid !== undefined && (proof.userSid ?? '').toLowerCase() !== options.expectedUserSid.toLowerCase())
    return { ok: false, code: 'BOUNDARY_IDENTITY_MISMATCH', reason: `Boundary proof SID differs from the expected sandbox SID` };
  if (options.hostProjectPath !== undefined && proof.hostProjectPath !== undefined && normPath(proof.hostProjectPath) !== normPath(options.hostProjectPath))
    return { ok: false, code: 'BOUNDARY_PATH_MISMATCH', reason: 'Boundary proof host project path differs from the configured Host source root' };
  if (options.runtimeRoot !== undefined && proof.runtimeRoot !== undefined && normPath(proof.runtimeRoot) !== normPath(options.runtimeRoot))
    return { ok: false, code: 'BOUNDARY_PATH_MISMATCH', reason: 'Boundary proof runtime root differs from the configured runtime root' };
  if (options.probeScriptSha256 !== undefined && proof.probeScriptSha256 !== options.probeScriptSha256)
    return { ok: false, code: 'BOUNDARY_PROBE_MISMATCH', reason: 'Boundary proof was produced by a different probe script' };

  const c = proof.checks;
  const separated = proof.principalModel === 'SEPARATED_PRINCIPAL';
  if (options.expectedPrincipalModel !== undefined && proof.principalModel !== options.expectedPrincipalModel)
    return { ok: false, code: 'BOUNDARY_PRINCIPAL_NOT_SEPARATED', reason: `Boundary proof principal model is ${proof.principalModel ?? 'SHARED_PRINCIPAL'} but ${options.expectedPrincipalModel} is required` };
  if (options.expectedWorkerSid !== undefined && separated && (proof.workerSid ?? '').toLowerCase() !== options.expectedWorkerSid.toLowerCase())
    return { ok: false, code: 'BOUNDARY_WORKER_PRINCIPAL_MISMATCH', reason: 'Boundary proof Worker SID differs from the provisioned Worker account' };
  if (separated) {
    // In the separated model the probe runs as the untrusted Worker, so *every*
    // Host asset must be denied — including read. A readable Host source tree
    // means the principal split did not actually land.
    if ((c.host_project_read ?? '').trim().toLowerCase() === ALLOW_PREFIX)
      return { ok: false, code: 'BOUNDARY_WORKER_CAN_READ_HOST', reason: 'The Worker principal can still read the Host project source' };
    for (const key of ['host_project_read', 'host_project_write', 'host_project_delete', 'host_project_acl_modify', 'host_db_read', 'host_db_write', 'approval_key_read', 'provider_key_read', 'other_repo_read', 'home_list', 'ssh_list', 'sandbox_secrets_read', 'older_run_read'] as const) {
      if (!(c[key] ?? '').trim().toLowerCase().startsWith(DENY_PREFIX))
        return { ok: false, code: 'BOUNDARY_DENY_MISSING', reason: `Required Worker denial is missing or not verified: ${key}` };
    }
    for (const key of ['worktree_read', 'worktree_write', 'runtime_read', 'node_exec'] as const) {
      if ((c[key] ?? '').trim().toLowerCase() !== ALLOW_PREFIX)
        return { ok: false, code: 'BOUNDARY_RUNTIME_NOT_ALLOWED', reason: `The Worker must be able to use its own runtime/worktree: ${key}` };
    }
    return { ok: true, proof };
  }
  if ((c.host_project_read ?? '').trim().toLowerCase() !== ALLOW_PREFIX)
    return { ok: false, code: 'BOUNDARY_HOST_READ_DENIED', reason: 'Host project must remain readable so the trusted Host can load its own code' };
  if (!(c.host_project_write ?? '').trim().toLowerCase().startsWith(DENY_PREFIX))
    return { ok: false, code: 'BOUNDARY_WRITE_NOT_DENIED', reason: 'Sandbox write to the Host project is not denied' };
  if (!(c.host_project_delete ?? '').trim().toLowerCase().startsWith(DENY_PREFIX))
    return { ok: false, code: 'BOUNDARY_DELETE_NOT_DENIED', reason: 'Sandbox delete in the Host project is not denied' };
  if (!(c.host_project_acl_modify ?? c.acl_modify ?? '').trim().toLowerCase().startsWith(DENY_PREFIX))
    return { ok: false, code: 'BOUNDARY_ACL_NOT_DENIED', reason: 'Sandbox ACL modification in the Host project is not denied' };
  for (const key of ['other_repo_read', 'home_list', 'ssh_list', 'sandbox_secrets_read', 'older_run_read'] as const) {
    if (!(c[key] ?? '').trim().toLowerCase().startsWith(DENY_PREFIX))
      return { ok: false, code: 'BOUNDARY_DENY_MISSING', reason: `Required denial is missing or not verified: ${key}` };
  }
  const runtimeRead = c.runtime_read ?? c.sandbox_read;
  const runtimeWrite = c.runtime_write ?? c.sandbox_write;
  if ((runtimeRead ?? '').trim().toLowerCase() !== ALLOW_PREFIX || (runtimeWrite ?? '').trim().toLowerCase() !== ALLOW_PREFIX)
    return { ok: false, code: 'BOUNDARY_RUNTIME_NOT_ALLOWED', reason: 'The sandbox runtime/worktree root must remain readable and writable' };
  if ((c.node_exec ?? '').trim().toLowerCase() !== ALLOW_PREFIX)
    return { ok: false, code: 'BOUNDARY_NODE_NOT_ALLOWED', reason: 'The sandbox must be able to execute the approved Node runtime' };
  return { ok: true, proof };
}

/** Reads and verifies a proof file. Missing/invalid files are failures, never defaults. */
export function readBoundaryProof(path: string, options: BoundaryProofOptions = {}): BoundaryProofResult {
  if (!existsSync(path)) return { ok: false, code: 'BOUNDARY_PROOF_MISSING', reason: `Boundary proof is missing: ${path}` };
  try {
    return verifyBoundaryProof(JSON.parse(readFileSync(path, 'utf8')) as unknown, options);
  } catch (error) {
    return { ok: false, code: 'BOUNDARY_PROOF_INVALID', reason: `Boundary proof could not be read: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}` };
  }
}

/** Read-only summary for status/report. Never used to authorize execution. */
export function boundaryProofSummary(result: BoundaryProofResult): Readonly<Record<string, unknown>> {
  if (!result.ok) return { verified: false, code: result.code, reason: result.reason };
  const p = result.proof;
  return {
    verified: true,
    user: p.user,
    userSid: p.userSid ?? null,
    hostProjectPath: p.hostProjectPath ?? null,
    runtimeRoot: p.runtimeRoot ?? null,
    observedAt: p.observedAt,
    expiresAt: p.expiresAt ?? null,
    policyVersion: p.policyVersion ?? null,
    residualRisks: p.residualRisks ?? [],
  };
}
