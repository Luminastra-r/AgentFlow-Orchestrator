import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { Hash, Id, Text, Utc } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ExecutionKernel } from '../execution/kernel.js';

/** A local, operator-signed approval. The Host only trusts a durable receipt
 * written by the trusted approval CLI; an actor string alone is never enough. */
export const ApprovalPayloadSchema = z.strictObject({
  version: z.literal(1),
  token_id: Id,
  project_id: Id,
  plan_version_id: Id,
  plan_hash: Hash,
  contract_hash: Hash.optional(),
  scope: z.enum(['PLAN_APPROVAL', 'PROJECT_ACCEPTANCE']),
  approver: Text,
  approver_sid: Text,
  issued_at: Utc,
  expires_at: Utc,
  nonce: Text.min(16).max(128),
});
export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;
export const ApprovalExpectedSchema = z.strictObject({
  project_id: Id, plan_version_id: Id, plan_hash: Hash, contract_hash: Hash.optional(), scope: z.enum(['PLAN_APPROVAL', 'PROJECT_ACCEPTANCE']),
});
export type ApprovalExpected = z.infer<typeof ApprovalExpectedSchema>;
export const ApprovalRecordSchema = z.strictObject({ token_hash: z.string().regex(/^[a-f0-9]{64}$/), payload: ApprovalPayloadSchema });
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

const TOKEN_PREFIX = 'v1';
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

/** The signing secret must be held by the operator, not by the sandbox.
 *
 * Preferred: a DPAPI(CurrentUser) sealed file, which the untrusted Worker cannot
 * open even if it can reach the path. The inline environment variable is kept
 * only for tests and is refused when `requireSealed` is set. */
export function loadApprovalSecret(env: NodeJS.ProcessEnv = process.env, options: { readonly requireSealed?: boolean; readonly python?: string; readonly toolPath?: string } = {}): string {
  const sealed = env.AGENTFLOW_APPROVAL_KEY_FILE;
  if (sealed !== undefined && sealed.length > 0) {
    ensure(existsSync(sealed), 'APPROVAL_KEY_FILE_MISSING', `Approval key file is missing: ${sealed}`);
    const python = options.python ?? env.AGENTFLOW_PYTHON ?? 'python';
    const tool = options.toolPath ?? env.AGENTFLOW_SECRET_TOOL ?? resolve('scripts/security/worker_secret.py');
    ensure(existsSync(tool), 'APPROVAL_SECRET_TOOL_MISSING', `Sealed-secret helper is missing: ${tool}`);
    let encoded = '';
    try {
      encoded = execFileSync(python, [tool, 'open', sealed], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    } catch (error) {
      ensure(false, 'APPROVAL_KEY_UNSEAL_FAILED', `The approval key could not be unsealed for this Windows profile: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`);
    }
    const value = Buffer.from(encoded.trim(), 'base64').toString('utf8');
    ensure(value.length >= 32, 'APPROVAL_SECRET_INVALID', 'Unsealed approval key is too short');
    return value;
  }
  ensure(options.requireSealed !== true, 'APPROVAL_KEY_NOT_SEALED', 'Production approval signing requires a DPAPI-sealed key file (AGENTFLOW_APPROVAL_KEY_FILE)');
  const inline = env.AGENTFLOW_APPROVAL_SECRET;
  if (inline !== undefined && inline.trim().length >= 32) return inline.trim();
  const file = env.AGENTFLOW_APPROVAL_KEY_FILE;
  if (file !== undefined && file.length > 0 && existsSync(file)) {
    const value = readFileSync(file, 'utf8').trim();
    ensure(value.length >= 32, 'APPROVAL_SECRET_INVALID', 'Approval key file must contain at least 32 characters');
    return value;
  }
  ensure(false, 'APPROVAL_SECRET_MISSING', 'AGENTFLOW_APPROVAL_SECRET or AGENTFLOW_APPROVAL_KEY_FILE is required');
}

export function issueApprovalToken(input: unknown, secret: string): string {
  ensure(secret.length >= 32, 'APPROVAL_SECRET_INVALID', 'Approval secret must be at least 32 characters');
  const payload = ApprovalPayloadSchema.parse(input);
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(`${TOKEN_PREFIX}.${body}`).digest('hex');
  return `${TOKEN_PREFIX}.${body}.${signature}`;
}

function parseToken(token: string): { body: string; signature: string; payload: ApprovalPayload } {
  const parts = token.split('.');
  ensure(parts.length === 3 && parts[0] === TOKEN_PREFIX && parts[1]!.length > 0 && /^[a-f0-9]{64}$/.test(parts[2] ?? ''), 'APPROVAL_TOKEN_INVALID', 'Approval token format is invalid');
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown; }
  catch { throw Object.assign(new Error('Approval token payload is not JSON'), { code: 'APPROVAL_TOKEN_INVALID' }); }
  return { body: parts[1]!, signature: parts[2]!, payload: ApprovalPayloadSchema.parse(payload) };
}

function signatureValid(body: string, signature: string, secret: string): boolean {
  const expected = createHmac('sha256', secret).update(`${TOKEN_PREFIX}.${body}`).digest('hex');
  const a = Buffer.from(expected, 'hex'), b = Buffer.from(signature, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyApprovalToken(token: string, secret: string, expectedInput: unknown, options: { kernel?: ExecutionKernel; now?: string } = {}): ApprovalPayload {
  ensure(secret.length >= 32, 'APPROVAL_SECRET_INVALID', 'Approval secret must be at least 32 characters');
  const expected = ApprovalExpectedSchema.parse(expectedInput);
  const parsed = parseToken(token);
  ensure(signatureValid(parsed.body, parsed.signature, secret), 'APPROVAL_SIGNATURE', 'Approval signature is not valid for this key');
  const payload = parsed.payload, now = options.now ?? new Date().toISOString();
  ensure(payload.scope === expected.scope, 'APPROVAL_SCOPE', 'Approval scope differs from the requested operation');
  ensure(payload.project_id === expected.project_id && payload.plan_version_id === expected.plan_version_id, 'APPROVAL_SCOPE', 'Approval is bound to another project or plan version');
  ensure(payload.plan_hash === expected.plan_hash, 'APPROVAL_PLAN_MISMATCH', 'Approval plan hash differs from the current approved content');
  if (expected.contract_hash !== undefined) ensure(payload.contract_hash === expected.contract_hash, 'APPROVAL_CONTRACT_MISMATCH', 'Approval contract hash differs from the approved contract');
  ensure(Date.parse(payload.issued_at) <= Date.parse(now) + MAX_FUTURE_SKEW_MS, 'APPROVAL_FUTURE', 'Approval was issued in the future');
  ensure(Date.parse(payload.expires_at) > Date.parse(now), 'APPROVAL_EXPIRED', 'Approval token has expired');
  if (options.kernel !== undefined) {
    const claimed = options.kernel.once('approval-nonce', `approval-nonce/${payload.nonce}`, { token_id: payload.token_id, payload_hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }, z.object({ token_id: Id }), () => ({ token_id: payload.token_id }));
    ensure(claimed.fresh, 'APPROVAL_REPLAY', 'Approval token was already used');
  }
  return payload;
}

/** Trusted operator step: verify the token and persist a plan-bound receipt the
 * Host can read without holding the signing secret. */
export function recordPlanApproval(kernel: ExecutionKernel, token: string, secret: string, expectedInput: unknown, now?: string): { fresh: boolean; record: ApprovalRecord } {
  const expected = ApprovalExpectedSchema.parse(expectedInput);
  const payload = verifyApprovalToken(token, secret, expected, { kernel, ...(now !== undefined ? { now } : {}) });
  const record = ApprovalRecordSchema.parse({ token_hash: createHash('sha256').update(token).digest('hex'), payload });
  const result = kernel.once('plan-approval', `plan-approval/${payload.plan_version_id}`, record, ApprovalRecordSchema, () => record);
  return { fresh: result.fresh, record: result.result };
}

/** Read-only Host gate. It never holds the signing secret and never mints a receipt. */
export function readPlanApproval(kernel: ExecutionKernel, planVersionId: string, planHash: string, now: string): { valid: true; record: ApprovalRecord } | { valid: false; reason: string } {
  const receipt = kernel.store.atomic(tx => tx.repositories.receipts.get(`plan-approval/${Id.parse(planVersionId)}`));
  if (!receipt) return { valid: false, reason: 'APPROVAL_RECEIPT_MISSING' };
  const parsed = ApprovalRecordSchema.safeParse(receipt.result);
  if (!parsed.success) return { valid: false, reason: 'APPROVAL_RECEIPT_INVALID' };
  const record = parsed.data;
  if (record.payload.scope !== 'PLAN_APPROVAL') return { valid: false, reason: 'APPROVAL_SCOPE' };
  if (record.payload.plan_version_id !== planVersionId || record.payload.plan_hash !== planHash) return { valid: false, reason: 'APPROVAL_PLAN_MISMATCH' };
  if (Date.parse(record.payload.expires_at) <= Date.parse(now)) return { valid: false, reason: 'APPROVAL_EXPIRED' };
  return { valid: true, record };
}
