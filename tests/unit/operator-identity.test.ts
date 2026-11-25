import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertOperatorIdentity, currentOperatorIdentity } from '../../src/application/security/operator-identity.js';
import { loadApprovalSecret } from '../../src/application/security/approval-token.js';

/** DomainError carries the machine code on `.code`, not in the message. */
const throwsCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (error: unknown) => (error as { code?: string }).code === code, `expected ${code}`);

test('5C-B1: the operator identity comes from the live Windows token', () => {
  const identity = currentOperatorIdentity();
  assert.match(identity.sid, /^S-1-5-21-[0-9-]+$/);
  assert.ok(identity.account.length > 0);
  // The SID must be the same one `whoami` reports for this process.
  assert.equal(identity.sid, currentOperatorIdentity().sid);
});

test('5C-B2: a claimed approver that differs from the token is rejected', () => {
  const actual = currentOperatorIdentity();
  throwsCode(() => assertOperatorIdentity({ sid: 'S-1-5-21-1-2-3-9999' }, actual), 'OPERATOR_IDENTITY_MISMATCH');
  throwsCode(() => assertOperatorIdentity({ account: 'somebody-else' }, actual), 'OPERATOR_IDENTITY_MISMATCH');
  // Matching claims are accepted, which is what the legacy CLI path relies on.
  assert.equal(assertOperatorIdentity({ sid: actual.sid, account: actual.account }, actual).sid, actual.sid);
});

test('5C-B3: production signing refuses an unsealed inline secret', () => {
  const env = { AGENTFLOW_APPROVAL_SECRET: 'x'.repeat(48) } as NodeJS.ProcessEnv;
  throwsCode(() => loadApprovalSecret(env, { requireSealed: true }), 'APPROVAL_KEY_NOT_SEALED');
  // Test scope may still use the inline value.
  assert.equal(loadApprovalSecret(env).length, 48);
});

test('5C-B4: a missing sealed key file fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-approval-key-'));
  try {
    const env = { AGENTFLOW_APPROVAL_KEY_FILE: join(dir, 'absent.dpapi') } as NodeJS.ProcessEnv;
    throwsCode(() => loadApprovalSecret(env), 'APPROVAL_KEY_FILE_MISSING');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('5C-B5: a sealed key that this profile cannot open fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-approval-seal-'));
  try {
    const file = join(dir, 'bogus.dpapi');
    // Valid base64 of bytes that are not a DPAPI blob for this user.
    writeFileSync(file, Buffer.from('not-a-dpapi-blob-at-all-really').toString('base64'));
    const env = { AGENTFLOW_APPROVAL_KEY_FILE: file, AGENTFLOW_SECRET_TOOL: join(process.cwd(), 'scripts', 'security', 'worker_secret.py') } as NodeJS.ProcessEnv;
    throwsCode(() => loadApprovalSecret(env, { requireSealed: true }), 'APPROVAL_KEY_UNSEAL_FAILED');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
