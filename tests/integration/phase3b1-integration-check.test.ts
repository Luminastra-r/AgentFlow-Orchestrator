import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { evaluateIntegration } from '../../src/application/delivery/integration.js';
import type { ExecutionStore } from '../../src/ports/execution-store.js';
import type { EvidenceService } from '../../src/application/execution/evidence.js';

test('integration check runs configured command and binds accepted artifact bytes', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'af-integration-')));
  try {
    writeFileSync(join(root, 'output.txt'), 'actual');
    const digest = createHash('sha256').update('actual').digest('hex');
    const projectId = randomUUID(), planVersionId = randomUUID(), taskId = randomUUID(), attemptId = randomUUID(), acceptanceId = randomUUID(), artifactId = randomUUID();
    const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
    const snapshot = { requirements: ['goal'] };
    const version = { id: planVersionId, planId: randomUUID(), snapshot, contentHash: hash(snapshot), approval: { contentHash: hash(snapshot) }, status: 'APPROVED' };
    const plan = { activeVersionId: planVersionId, projectId, runId: randomUUID() };
    const task = { id: taskId, projectId, planVersionId, status: 'COMPLETED', acceptanceId, specHash: 'spec' };
    const acceptance = { id: acceptanceId, specHash: 'spec', artifactEvidenceIds: [artifactId], snapshotDigest: 'snapshot' };
    const record = { id: artifactId, attemptId, taskId, projectId, planVersionId, evidenceSource: 'RUNTIME_OBSERVATION' };
    const head = { taskId, attemptId }, gate = { attemptId, acceptanceId, status: 'ACCEPTED' };
    const events: unknown[] = [], receipts = new Map<string, unknown>();
    const tx = { repositories: { versions: { get: () => version }, plans: { get: () => plan }, tasks: { get: () => task }, acceptances: { get: () => acceptance }, events: { append: (v: unknown) => events.push(v), nextSequence: () => events.length + 1 }, receipts: { get: (k: string) => receipts.get(k), insert: (r: { key: string }) => receipts.set(r.key, r) } }, get: () => record, list: (name: string) => name === 'execution_heads' ? [head] : name === 'execution_gate_results' ? [gate] : [] };
    const kernel = new ExecutionKernel({ atomic: (fn: (tx: unknown) => unknown) => fn(tx) } as unknown as ExecutionStore, { hash, id: randomUUID, now: () => '2026-11-07T00:00:00.000Z' });
    const evidence = { inspect: () => ({ valid: true, content: { runtimeSource: { name: 'output.txt', observedHash: digest, source: 'AUTHORIZED_FILE_READ' } } }) } as unknown as EvidenceService;
    const config = { projectId, planVersionId, root, taskIds: [taskId], files: [{ path: 'output.txt', sha256: digest }], executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 };
    assert.throws(() => evaluateIntegration(kernel, evidence, config, 'unauthorized'), /authorization/i);
    const authorize = () => true;
    const pass = evaluateIntegration(kernel, evidence, config, 'pass', authorize);
    assert.equal(pass.status, 'CHECKS_PASSED');
    assert.deepEqual(evaluateIntegration(kernel, evidence, config, 'pass', authorize), pass);
    assert.throws(() => evaluateIntegration(kernel, evidence, { ...config, args: ['-e', 'process.exit(1)'] }, 'pass', authorize));
    const storedClaim = receipts.get('pass/claim');
    receipts.delete('pass');
    assert.throws(() => evaluateIntegration(kernel, evidence, config, 'pass', authorize), /already claimed/i);
    assert.ok(storedClaim);
    assert.equal(evaluateIntegration(kernel, evidence, { ...config, args: ['-e', 'process.exit(1)'] }, 'fail', authorize).status, 'REJECTED');
    writeFileSync(join(root, 'output.txt'), 'changed');
    assert.throws(() => evaluateIntegration(kernel, evidence, config, 'stale', authorize));
    assert.equal(events.length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
