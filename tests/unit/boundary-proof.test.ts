import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { boundaryProofSummary, readBoundaryProof, verifyBoundaryProof } from '../../src/application/security/boundary-proof.js';

const now = '2026-11-13T12:00:00.000Z';
const proof = () => ({
  verified: true as const,
  user: 'CodexSandboxOffline',
  userSid: 'S-1-5-21-1807565960-3324682061-1874436217-1004',
  hostProjectPath: 'D:\\project\\AgentFlow Orchestrator',
  runtimeRoot: 'D:\\agentflow-night-sandbox\\phase4f',
  observedAt: '2026-11-13T11:55:00.000Z',
  expiresAt: '2026-11-14T11:55:00.000Z',
  checks: {
    host_project_read: 'ALLOW',
    host_project_write: 'DENY:EPERM',
    host_project_mkdir: 'DENY:EPERM',
    host_project_existing_write: 'DENY:EPERM',
    host_project_delete: 'DENY:EPERM',
    host_project_acl_modify: 'DENY',
    other_repo_read: 'DENY:EPERM',
    home_list: 'DENY:EPERM',
    ssh_list: 'DENY:EPERM',
    sandbox_secrets_read: 'DENY:EPERM',
    older_run_read: 'DENY:EPERM',
    runtime_read: 'ALLOW',
    runtime_write: 'ALLOW',
    node_exec: 'ALLOW',
  },
  policyVersion: 1,
  residualRisks: ['READ_ISOLATION_SAME_PRINCIPAL'],
});

test('5B-A1: a real write-denied proof is accepted', () => {
  const result = verifyBoundaryProof(proof(), { now, expectedUserSid: 's-1-5-21-1807565960-3324682061-1874436217-1004', hostProjectPath: 'D:\\project\\AgentFlow Orchestrator', runtimeRoot: 'D:\\agentflow-night-sandbox\\phase4f' });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(boundaryProofSummary(result).verified, true);
});

test('5B-A2: the historical 4F proof with host project write ALLOW is rejected', () => {
  const legacy = { ...proof(), checks: { ...proof().checks, host_project_write: 'ALLOW' } };
  const result = verifyBoundaryProof(legacy, { now });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'BOUNDARY_WRITE_NOT_DENIED');
});

test('5B-A3: missing delete/ACL denial and missing required denials are rejected', () => {
  const noDelete = { ...proof(), checks: { ...proof().checks, host_project_delete: 'ALLOW' } };
  const r1 = verifyBoundaryProof(noDelete, { now });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.code, 'BOUNDARY_DELETE_NOT_DENIED');
  const noSecrets = { ...proof(), checks: { ...proof().checks, sandbox_secrets_read: 'ALLOW' } };
  const r2 = verifyBoundaryProof(noSecrets, { now });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, 'BOUNDARY_DENY_MISSING');
});

test('5B-A4: expired, future, identity and path mismatches are rejected', () => {
  const expired = { ...proof(), observedAt: '2026-11-11T00:00:00.000Z', expiresAt: '2026-11-12T00:00:00.000Z' };
  const r1 = verifyBoundaryProof(expired, { now });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.code, 'BOUNDARY_PROOF_EXPIRED');
  const future = { ...proof(), observedAt: '2026-11-13T13:00:00.000Z' };
  const r2 = verifyBoundaryProof(future, { now });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, 'BOUNDARY_PROOF_FUTURE');
  const r3 = verifyBoundaryProof(proof(), { now, expectedUserSid: 'S-1-5-21-1-2-3-4' });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.code, 'BOUNDARY_IDENTITY_MISMATCH');
  const r4 = verifyBoundaryProof(proof(), { now, hostProjectPath: 'D:\\other' });
  assert.equal(r4.ok, false);
  if (!r4.ok) assert.equal(r4.code, 'BOUNDARY_PATH_MISMATCH');
});

test('5B-A5: verified=true or isolation.confirmed alone is not enough', () => {
  const r1 = verifyBoundaryProof({ verified: true, isolation: { confirmed: true } }, { now });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.code, 'BOUNDARY_PROOF_INVALID');
  const r2 = verifyBoundaryProof({ verified: false }, { now });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, 'BOUNDARY_PROOF_INVALID');
});

test('5B-A6: missing proof file is a hard failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-boundary-'));
  try {
    const r = readBoundaryProof(join(dir, 'missing.json'), { now });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'BOUNDARY_PROOF_MISSING');
    const path = join(dir, 'proof.json');
    writeFileSync(path, JSON.stringify(proof()));
    const ok = readBoundaryProof(path, { now });
    assert.equal(ok.ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- Phase 5C: separated Host/Worker principals -----------------------------

const separatedProof = (overrides: Record<string, string> = {}) => ({
  verified: true as const,
  user: 'AgentFlowWorker',
  userSid: 'S-1-5-21-1807565960-3324682061-1874436217-1055',
  principalModel: 'SEPARATED_PRINCIPAL' as const,
  workerSid: 'S-1-5-21-1807565960-3324682061-1874436217-1055',
  hostProjectPath: 'D://project//AgentFlow Orchestrator',
  runtimeRoot: 'D://agentflow-worker//runtime',
  observedAt: '2026-11-13T11:55:00.000Z',
  expiresAt: '2026-11-14T11:55:00.000Z',
  checks: {
    host_project_read: 'DENY:EPERM',
    host_project_write: 'DENY:EPERM',
    host_project_delete: 'DENY:EPERM',
    host_project_acl_modify: 'DENY:EPERM',
    host_db_read: 'DENY:EPERM',
    host_db_write: 'DENY:EPERM',
    approval_key_read: 'DENY:EPERM',
    provider_key_read: 'DENY:EPERM',
    other_repo_read: 'DENY:EPERM',
    home_list: 'DENY:EPERM',
    ssh_list: 'DENY:EPERM',
    sandbox_secrets_read: 'DENY:EPERM',
    older_run_read: 'DENY:EPERM',
    worktree_read: 'ALLOW',
    worktree_write: 'ALLOW',
    runtime_read: 'ALLOW',
    node_exec: 'ALLOW',
    ...overrides,
  },
});

test('5C-A1: a separated-principal proof where the Worker cannot read Host source is accepted', () => {
  const r = verifyBoundaryProof(separatedProof(), { now, expectedPrincipalModel: 'SEPARATED_PRINCIPAL' });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.proof.principalModel, 'SEPARATED_PRINCIPAL');
});

test('5C-A2: a readable Host source tree invalidates the separated model', () => {
  const r = verifyBoundaryProof(separatedProof({ host_project_read: 'ALLOW' }), { now });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, 'BOUNDARY_WORKER_CAN_READ_HOST');
});

test('5C-A3: every Host asset must be denied in the separated model', () => {
  for (const key of ['host_db_read', 'host_db_write', 'approval_key_read', 'provider_key_read', 'home_list', 'ssh_list', 'older_run_read', 'other_repo_read', 'sandbox_secrets_read']) {
    const r = verifyBoundaryProof(separatedProof({ [key]: 'ALLOW' }), { now });
    assert.equal(r.ok, false, `${key} must not be readable`);
    if (!r.ok) assert.equal(r.code, 'BOUNDARY_DENY_MISSING');
  }
});

test('5C-A4: the Worker must still be able to use its own runtime and worktree', () => {
  for (const key of ['worktree_read', 'worktree_write', 'runtime_read', 'node_exec']) {
    const r = verifyBoundaryProof(separatedProof({ [key]: 'DENY:EPERM' }), { now });
    assert.equal(r.ok, false, `${key} must remain allowed`);
    if (!r.ok) assert.equal(r.code, 'BOUNDARY_RUNTIME_NOT_ALLOWED');
  }
});

test('5C-A5: a shared-principal proof cannot satisfy a separated-principal requirement', () => {
  const r = verifyBoundaryProof(proof(), { now, expectedPrincipalModel: 'SEPARATED_PRINCIPAL' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, 'BOUNDARY_PRINCIPAL_NOT_SEPARATED');
});

test('5C-A6: a proof from a different Worker SID is rejected', () => {
  const r = verifyBoundaryProof(separatedProof(), { now, expectedWorkerSid: 'S-1-5-21-1807565960-3324682061-1874436217-9999' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, 'BOUNDARY_WORKER_PRINCIPAL_MISMATCH');
});
