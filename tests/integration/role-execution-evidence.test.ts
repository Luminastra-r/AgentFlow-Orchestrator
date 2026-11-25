import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { RoleExecutionEvidenceService, type InvocationEvidenceLookup } from '../../src/application/roles/execution-evidence.js';
import { AgentRegistry } from '../../src/application/agents/registry.js';
import { SqliteAgentStore } from '../../src/infrastructure/persistence/sqlite/agent-store.js';
import { defaultRoleContractConfig } from '../../src/application/roles/role-service.js';
import { executionFixture, planSnapshot } from '../fixtures/execution-helpers.js';

async function resultFixture(t: TestContext) {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin');
    const registry = new AgentRegistry(new SqliteAgentStore(f.db), f.clock);
    const role = registry.registerRoleContract(defaultRoleContractConfig('BUILDER', { project_id: f.project.id, role_id: 'builder', permission_scope: { task_ids: [f.task.id], workspace_aliases: [], read_roots: [f.directory], write_roots: [f.directory] }, model_routing_policy: { policy: 'COST_FIRST', allowed_profile_ids: ['fake'], requires_escalation_reason: false } }), 'role');
    const invocation_id = randomUUID(), invocation = { invocation_id, role_contract_id: role.id, scope: { project_id: f.project.id, plan_version_id: f.version.id, task_id: f.task.id, attempt_id: a.id, execution_generation: a.executionGeneration } };
    // Trusted lookup is deliberately a port: its durable production implementation
    // belongs to RoleInvocationService. Worker inputs cannot supply this envelope.
    const lookup: InvocationEvidenceLookup = { get(id, projectId) { assert.equal(id, invocation_id); assert.equal(projectId, f.project.id); return { invocation, operation: f.operations.list(a.id)[0]! }; } };
    const collector = new RoleExecutionEvidenceService(f.kernel, f.evidence, f.gate, lookup);
    const input = { invocation_id, project_id: f.project.id, summary: 'Development complete; all tests pass.', evidence_ids: [] as string[] };
    return { ...f, a, role, invocation, lookup, collector, input };
}

test('role result text is untrusted and original Gate rejects missing execution evidence', async t => {
    const f = await resultFixture(t), result = f.collector.evaluate(f.input, 'result');
    assert.notEqual(result.gate.status, 'ACCEPTED');
    assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
    assert.ok(f.gate.incidents(f.a.id).length);
    const body = f.evidence.inspect(result.receipt).content as { authority: string; claim_evidence_id: string };
    assert.equal(body.authority, 'ATTRIBUTION_ONLY');
    const claim = f.store.atomic(tx => tx.get('evidence_records', body.claim_evidence_id));
    assert.equal(claim.evidenceSource, 'AGENT_SELF_REPORT');
    assert.equal(result.receipt.operationId, f.operations.list(f.a.id)[0]!.id);
    assert.equal(result.receipt.planVersionId, f.version.id);
});

test('role result replay reuses evidence, Gate and event identities', async t => {
    const f = await resultFixture(t), first = f.collector.evaluate(f.input, 'result'), count = f.core.events(f.task.id).length;
    assert.deepEqual(f.collector.evaluate(f.input, 'result'), first);
    assert.equal(f.core.events(f.task.id).length, count);
    assert.throws(() => f.collector.collect({ ...f.input, summary: 'different claim' }, 'result'), /different input/);
});

test('old plan role result is archived under original ownership and cannot mutate new plan', async t => {
    const f = await resultFixture(t);
    await f.agent.isolate(f.a, 'isolate');
    const next = f.core.createVersion(f.plan.id, f.version.id, planSnapshot(f.task.spec.executionContract!), 'v2');
    f.core.approveVersion(next.id, 1, next.contentHash, 'owner', 'approve2');
    f.core.activateVersion(next.id, f.version.id, 'activate2');
    f.core.refreshReadiness(next.id, 'ready2');
    const tasks = f.core.tasks(next.id), before = structuredClone(tasks);
    const result = f.collector.evaluate(f.input, 'late');
    assert.equal(result.gate.status, 'REJECTED');
    assert.equal(result.receipt.planVersionId, f.version.id);
    assert.deepEqual(f.core.tasks(next.id), before);
    assert.match(result.gate.reasons.join(' '), /old version\/generation/);
});

test('role result cannot adopt evidence from another Attempt', async t => {
    const f = await resultFixture(t);
    await f.agent.isolate(f.a, 'isolate');
    const paused = f.core.getTask(f.task.id);
    f.core.transition(paused.id, paused.rowVersion, 'READY', 'authorized retry', { blockResolved: true, quiescent: true }, 'retry');
    const next = await f.agent.begin(f.task.id, 'next');
    const other = f.evidence.recorder('SYSTEM_VERIFICATION', 'test').record({ attemptId: next.id, operationId: null, evidenceType: 'TEST_REPORT', content: { passed: true } }, 'other');
    assert.throws(() => f.collector.collect({ ...f.input, evidence_ids: [other.id] }, 'wrong'), /another Attempt/);
});

test('tampered evidence remains invalid and cannot be laundered through an attribution receipt', async t => {
    const f = await resultFixture(t);
    const artifact = f.evidence.recorder('RUNTIME_OBSERVATION', 'file-reader').record({ attemptId: f.a.id, operationId: null, evidenceType: 'FILE_ARTIFACT', content: { file: 'original' } }, 'artifact');
    writeFileSync(f.files.path(artifact.id), 'tampered');
    const result = f.collector.evaluate({ ...f.input, evidence_ids: [artifact.id] }, 'result');
    assert.equal(result.gate.status, 'REJECTED');
    const body = f.evidence.inspect(result.receipt).content as { evidence_references: { valid: boolean }[] };
    assert.equal(body.evidence_references[0]!.valid, false);
});

test('unknown or undispatched invocation and caller-supplied scope cannot fabricate a result', async t => {
    const f = await resultFixture(t);
    assert.throws(() => f.collector.collect({ ...f.input, invocation_id: randomUUID() }, 'unknown'));
    assert.throws(() => f.collector.collect({ ...f.input, project_id: randomUUID() }, 'wrong-project'));
    assert.throws(() => f.collector.collect({ ...f.input, scope: f.invocation.scope } as typeof f.input, 'scope'), /Unrecognized key/);
    const deferred = new RoleExecutionEvidenceService(f.kernel, f.evidence, f.gate, { get: () => ({ invocation: f.invocation, operation: null }) });
    assert.throws(() => deferred.collect(f.input, 'deferred'), /cannot report execution results/);
});
