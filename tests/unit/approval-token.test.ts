import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { openDatabase, migrate } from '../../src/infrastructure/persistence/sqlite/database.js';
import { SqliteExecutionStore } from '../../src/infrastructure/persistence/sqlite/execution-store.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { runtime } from '../../src/infrastructure/runtime.js';
import { issueApprovalToken, readPlanApproval, recordPlanApproval, verifyApprovalToken } from '../../src/application/security/approval-token.js';

const now = '2026-11-13T12:00:00.000Z';
const secret = 'phase-5b-test-approval-secret-0123456789abcdef';
const ids = {
  project: '11111111-1111-4111-8111-111111111111',
  planVersion: '22222222-2222-4222-8222-222222222222',
  planHash: 'a'.repeat(64),
};
const payload = (overrides: Record<string, unknown> = {}) => ({
  version: 1 as const, token_id: randomUUID(), project_id: ids.project, plan_version_id: ids.planVersion, plan_hash: ids.planHash,
  scope: 'PLAN_APPROVAL' as const, approver: 'rau12', approver_sid: 'S-1-5-21-1807565960-3324682061-1874436217-1001',
  issued_at: '2026-11-13T11:55:00.000Z', expires_at: '2026-11-13T13:00:00.000Z', nonce: randomUUID(), ...overrides,
});
const expected = { project_id: ids.project, plan_version_id: ids.planVersion, plan_hash: ids.planHash, scope: 'PLAN_APPROVAL' as const };

test('5B-D1: a valid signed approval is accepted and an actor string alone is rejected', () => {
  const token = issueApprovalToken(payload(), secret);
  const verified = verifyApprovalToken(token, secret, expected, { now });
  assert.equal(verified.project_id, ids.project);
  assert.equal(verified.plan_hash, ids.planHash);
  assert.throws(() => verifyApprovalToken('human:phase4f-owner', secret, expected, { now }), /format/i);
});

test('5B-D2: forged signatures, plan changes and expired tokens are rejected', () => {
  const token = issueApprovalToken(payload(), secret);
  const forged = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
  assert.throws(() => verifyApprovalToken(forged, secret, expected, { now }), /signature/i);
  assert.throws(() => verifyApprovalToken(token, `${secret}-wrong`, expected, { now }), /signature/i);
  assert.throws(() => verifyApprovalToken(token, secret, { ...expected, plan_hash: 'b'.repeat(64) }, { now }), /plan hash/i);
  const expired = issueApprovalToken(payload({ expires_at: '2026-11-13T11:59:00.000Z' }), secret);
  assert.throws(() => verifyApprovalToken(expired, secret, expected, { now }), /expired/i);
});

test('5B-D3: a token is single-use and the plan-bound receipt is readable by the Host without the secret', () => {
  const db = openDatabase(':memory:');
  try {
    migrate(db);
    const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
    const token = issueApprovalToken(payload(), secret);
    const recorded = recordPlanApproval(kernel, token, secret, expected, now);
    assert.equal(recorded.fresh, true);
    assert.equal(recorded.record.payload.plan_hash, ids.planHash);
    assert.throws(() => verifyApprovalToken(token, secret, expected, { now, kernel }), /already used/i);
    const read = readPlanApproval(kernel, ids.planVersion, ids.planHash, now);
    assert.equal(read.valid, true);
    if (read.valid) assert.equal(read.record.payload.approver_sid, 'S-1-5-21-1807565960-3324682061-1874436217-1001');
    const wrong = readPlanApproval(kernel, ids.planVersion, 'c'.repeat(64), now);
    assert.equal(wrong.valid, false);
    if (!wrong.valid) assert.equal(wrong.reason, 'APPROVAL_PLAN_MISMATCH');
    const expiredRead = readPlanApproval(kernel, ids.planVersion, ids.planHash, '2026-11-13T14:00:00.000Z');
    assert.equal(expiredRead.valid, false);
    if (!expiredRead.valid) assert.equal(expiredRead.reason, 'APPROVAL_EXPIRED');
  } finally { db.close(); }
});

test('5B-D4: a missing plan approval receipt blocks the Host gate', () => {
  const db = openDatabase(':memory:');
  try {
    migrate(db);
    const kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
    const read = readPlanApproval(kernel, ids.planVersion, ids.planHash, now);
    assert.equal(read.valid, false);
    if (!read.valid) assert.equal(read.reason, 'APPROVAL_RECEIPT_MISSING');
  } finally { db.close(); }
});
