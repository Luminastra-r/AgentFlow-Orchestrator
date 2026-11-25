import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runtime, LocalEvidenceFiles, assertAttemptTransition, assertOperationTransition, migrations, openDatabase, migrate, Core, SqliteUnitOfWork } from '../../src/index.js';
import { executionFixture, planSnapshot } from '../fixtures/execution-helpers.js';
test('local task with zero MODEL_INVOCATION passes contract, evidence and actual output checks', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), result = await f.agent.execute(a, { model: false }, 'local');
    assert.equal(result.status, 'ACCEPTED');
    assert.equal(f.core.getTask(f.task.id).status, 'COMPLETED');
    assert.equal(f.attempts.get(a.id).status, 'SUCCEEDED');
    assert.equal(f.operations.list(a.id).filter(o => o.operationType === 'MODEL_INVOCATION').length, 0);
});
test('model execution records actual operations, price usage and unused reservation release', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin');
    const result = await f.agent.execute(a, { model: true, pricingId: f.price.id, estimate: { inputTokens: 120, outputTokens: 30, cachedTokens: 0 } }, 'model');
    assert.equal(result.status, 'ACCEPTED');
    const balance = f.budget.balance(f.account.id);
    assert.equal(balance.spent, 130);
    assert.equal(balance.held, 0);
    assert.equal(balance.available, 99870);
    assert.equal(f.budget.ledger().filter(e => e.kind === 'SETTLE').length, 1);
});
test('Agent self report is retained but cannot satisfy operations/evidence', async (t) => {
    const f = executionFixture(t, { model: true }), a = await f.agent.begin(f.task.id, 'begin'), result = await f.agent.execute(a, { model: true, selfReportOnly: true }, 'false-complete');
    assert.notEqual(result.status, 'ACCEPTED');
    assert.notEqual(f.core.getTask(f.task.id).status, 'COMPLETED');
    assert.equal(f.gate.incidents(a.id)[0]?.actualOperations.MODEL_INVOCATION, 0);
    assert.ok(f.gate.incidents(a.id)[0]?.agentSelfReport.length);
    assert.match(f.gate.markdown(f.gate.incidents(a.id)[0]?.id ?? ''), /untrusted/);
});
test('required automated checks cannot be replaced with a completion claim', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), result = await f.agent.execute(a, { model: false, failTest: true }, 'fail');
    assert.equal(result.status, 'REJECTED');
    assert.equal(f.core.getTask(f.task.id).status, 'REVIEW');
});
test('duplicate completion with same key returns original gate without double effects', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), first = await f.agent.execute(a, { model: false }, 'execute');
    const duplicate = f.gate.submit(a.id, 'Fake execution completed; see runtime/provider evidence', 'execute/complete');
    assert.deepEqual(duplicate, first);
    assert.equal(f.core.events(f.task.id).filter(e => e.eventType === 'task.completed').length, 1);
});
test('evidence ownership, immutable URI, hash and file size checks', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), recorder = f.evidence.recorder('RUNTIME_OBSERVATION', 'test-runtime');
    const e = recorder.record({ attemptId: a.id, operationId: null, evidenceType: 'FILE_ARTIFACT', content: { value: 'original' } }, 'file');
    assert.equal(f.evidence.verify(e.id).valid, true);
    writeFileSync(f.files.path(e.id), 'tampered');
    assert.equal(f.evidence.verify(e.id).valid, false);
    unlinkSync(f.files.path(e.id));
    assert.equal(f.evidence.verify(e.id).valid, false);
    assert.throws(() => f.files.path('../outside'), /UUID/);
    assert.throws(() => new LocalEvidenceFiles('relative'), /absolute/);
    const tiny = new LocalEvidenceFiles(join(f.directory, 'tiny'), 2);
    assert.throws(() => tiny.put(runtime.id(), Buffer.from('big')), /size/);
    assert.throws(() => recorder.record({ attemptId: a.id, operationId: runtime.id(), evidenceType: 'FILE_ARTIFACT', content: {} }, 'wrong-op'), /missing/);
});
test('Evidence source cannot be promoted by an Agent message; secrets/prompt are redacted', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), recorder = f.evidence.recorder('AGENT_SELF_REPORT', 'untrusted-agent');
    const e = recorder.record({ attemptId: a.id, operationId: null, evidenceType: 'MODEL_INVOCATION_RECORD', content: { authorization: 'Bearer secret', apiKey: 'sk-secretvalue123', prompt: 'private source', status: 'SUCCEEDED' } }, 'spoof');
    assert.equal(e.evidenceSource, 'AGENT_SELF_REPORT');
    const content = JSON.stringify(f.evidence.inspect(e).content);
    assert.doesNotMatch(content, /secretvalue|private source/);
});
test('Evidence revoked or expired cannot pass integrity eligibility', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'begin'), r = f.evidence.recorder('RUNTIME_OBSERVATION', 'test');
    const e = r.record({ attemptId: a.id, operationId: null, evidenceType: 'TEST_REPORT', content: {}, expiresAt: f.clock.now() }, 'expired');
    assert.equal(f.evidence.verify(e.id).valid, false);
    const x = r.record({ attemptId: a.id, operationId: null, evidenceType: 'TEST_REPORT', content: {} }, 'revoke');
    f.evidence.revoke(x.id);
    assert.equal(f.evidence.verify(x.id).valid, false);
});
test('symbolic link/junction roots are rejected without following them', t => {
    const f = executionFixture(t), link = join(f.directory, 'linked');
    symlinkSync(f.files.root, link, 'junction');
    assert.throws(() => new LocalEvidenceFiles(link), /symbolic link|junction/);
});
test('old PlanVersion Attempt retains evidence but cannot complete the new plan', async (t) => {
    const f = executionFixture(t), a = await f.agent.begin(f.task.id, 'old');
    await f.agent.isolate(a, 'isolation');
    const v2 = f.core.createVersion(f.plan.id, f.version.id, planSnapshot(f.task.spec.executionContract!), 'v2');
    f.core.approveVersion(v2.id, 1, v2.contentHash, 'owner', 'approve2');
    f.core.activateVersion(v2.id, f.version.id, 'switch');
    f.core.refreshReadiness(v2.id, 'ready2');
    const e = f.evidence.recorder('RUNTIME_OBSERVATION', 'late-runtime').record({ attemptId: a.id, operationId: null, evidenceType: 'FILE_ARTIFACT', content: { old: true } }, 'late');
    const gate = f.gate.submit(a.id, 'Late old result', 'old-result');
    assert.equal(gate.status, 'REJECTED');
    assert.equal(e.planVersionId, f.version.id);
    assert.equal(f.core.tasks(v2.id)[0]?.status, 'READY');
});
test('new Attempt advances generation and old Attempt cannot prepare new work', async (t) => {
    const f = executionFixture(t), first = await f.agent.begin(f.task.id, 'first');
    await f.agent.isolate(first, 'stop');
    const paused = f.core.getTask(f.task.id);
    f.core.transition(paused.id, paused.rowVersion, 'READY', 'Explicit isolated retry', { blockResolved: true, quiescent: true }, 'retry-ready');
    const second = await f.agent.begin(f.task.id, 'second');
    assert.equal(second.attemptNumber, 2);
    assert.ok(second.executionGeneration > first.executionGeneration);
    assert.throws(() => f.operations.prepare({ attemptId: first.id, operationType: 'FILE_PROCESSING', provider: f.adapter.provider, modelId: null, idempotencyKey: 'stale', payload: {}, paid: false, pricingSnapshotId: null }, 'stale'), /current/);
});
test('Attempt and Operation illegal transitions are rejected', () => {
    assert.throws(() => assertAttemptTransition('SUCCEEDED', 'RUNNING'), /forbidden/);
    assert.throws(() => assertAttemptTransition('CREATED', 'SUCCEEDED'), /forbidden/);
    assert.throws(() => assertOperationTransition('DISPATCHING', 'FAILED'), /forbidden/);
    assert.throws(() => assertOperationTransition('UNKNOWN', 'SUCCEEDED'), /forbidden/);
});
test('migration v2 to v3 preserves old events and unchanged migration checksums', t => {
    const f = executionFixture(t), db = openDatabase(join(f.directory, 'old.db'));
    t.after(() => db.close());
    migrate(db, migrations.slice(0, 2));
    const core = new Core(new SqliteUnitOfWork(db), runtime);
    const p = core.createProject({ name: 'old', repositoryPath: 'D:\\old' }, 'old');
    const before = core.events(), checks = db.prepare('SELECT version,checksum FROM schema_migrations').all();
    migrate(db);
    assert.deepEqual(core.events(), before);
    assert.equal(core.getProject(p.id).name, 'old');
    assert.deepEqual(db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=2').all(), checks);
});
