import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { runtime, type EventConsumer } from '../../src/index.js';
import { eventFixture, noOp, drain } from '../fixtures/event-helpers.js';

function effect(): EventConsumer { return { ...noOp('process-effect'), handle(e, ctx) { ctx.core.createProject({ name: 'Process effect', repositoryPath: 'D:\\process-effect' }, ctx.key('effect')); return { outcome: 'APPLIED', detail: e.id }; } }; }
function run(path: string, mode: string, projectId: string): ChildProcess { return fork(new URL('../fixtures/event-process-worker.js', import.meta.url), [path, mode, projectId], { silent: true }); }
async function exit(cp: ChildProcess): Promise<number | null> { const [code] = await once(cp, 'exit'); return typeof code === 'number' ? code : null; }

test('producer exits immediately after commit before any notification; recovery finds its event', { timeout: 10000 }, async t => {
  const f = eventFixture(t, [effect()]), cp = run(f.path, 'source-commit', f.project.id); t.after(() => cp.kill());
  assert.equal(await exit(cp), 29); f.engine.recover(); drain(f.engine);
  assert.equal(f.engine.status().inboxes.length, 1); assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, 2);
});
for (const [mode, code, committed] of [['claim-exit', 30, false], ['consumer-tx', 31, false], ['consumer-before-ack', 32, false], ['consumer-after-commit', 33, true]] as const)
  test(`${mode}: real process interruption preserves atomic consumption and resumes`, { timeout: 10000 }, async t => {
    const f = eventFixture(t, [effect()]); f.send('one'); const cp = run(f.path, mode, f.project.id); t.after(() => cp.kill());
    assert.equal(await exit(cp), code);
    assert.equal(f.engine.status().inboxes.length, committed ? 1 : 0);
    assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, committed ? 2 : 1);
    f.clock.advance(5000); f.engine.recover(); f.clock.advance(1000); drain(f.engine);
    assert.equal(f.engine.status().inboxes.length, 1); assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, 2);
  });
test('paused old process resumes after another Worker completes and cannot overwrite it', { timeout: 10000 }, async t => {
  const f = eventFixture(t, [effect()]); f.send(); const cp = run(f.path, 'claim-wait', f.project.id); t.after(() => cp.kill());
  await once(cp, 'message'); f.clock.advance(5000); f.engine.recover(); f.clock.advance(1000); drain(f.engine, 'new-worker');
  const succeeded = f.engine.status().deliveries[0]; assert.equal(succeeded?.status, 'SUCCEEDED');
  const finished = exit(cp); cp.send('resume'); await finished;
  assert.deepEqual(f.engine.status().deliveries[0], succeeded); assert.equal(f.engine.status().inboxes.length, 1);
});
test('Timer process exits after event insert before marker; recovery emits one event', { timeout: 10000 }, async t => {
  const f = eventFixture(t, [effect()]);
  f.engine.createTimer({ timerType: 'scheduled_check', dueAt: f.clock.now(), dedupeKey: 'crash-timer', projectId: f.project.id, runId: null, planVersionId: null, aggregateType: 'project', aggregateId: f.project.id, payload: null,
    retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100, jitter: 0 } });
  const cp = run(f.path, 'timer-crash', f.project.id); t.after(() => cp.kill()); assert.equal(await exit(cp), 34);
  assert.equal(f.core.events().filter(e => e.payload.kind === 'timer').length, 0);
  f.clock.advance(5000); f.engine.recover(); f.clock.advance(1000); drain(f.engine);
  assert.equal(f.core.events().filter(e => e.payload.kind === 'timer').length, 1);
});
test('Recovery interrupted during delivery creation is restartable', { timeout: 10000 }, async t => {
  const f = eventFixture(t, [effect()]); f.send(); const cp = run(f.path, 'recovery-crash', f.project.id); t.after(() => cp.kill());
  assert.equal(await exit(cp), 35); assert.equal(f.engine.status().deliveries.length, 0);
  f.engine.recover(); drain(f.engine); f.engine.recover(); assert.equal(f.engine.status().inboxes.length, 1);
});
test('two processes recover concurrently without duplicate delivery or effect', { timeout: 10000 }, async t => {
  const f = eventFixture(t, [effect()]); f.send(); const a = run(f.path, 'recover', f.project.id), b = run(f.path, 'recover', f.project.id);
  t.after(() => { a.kill(); b.kill(); }); const codes = await Promise.all([exit(a), exit(b)]); assert.deepEqual(codes, [0, 0]);
  assert.equal(f.engine.status().deliveries.length, 1); assert.equal(f.engine.status().inboxes.length, 1); assert.equal(f.core.events().filter(e => e.eventType === 'project.created').length, 2);
});
test('two processes compete for one live lease; only its owner can execute', { timeout: 10000 }, async t => {
  const f = eventFixture(t, [effect()]); f.send(); const cp = run(f.path, 'claim-wait', f.project.id); t.after(() => cp.kill());
  await once(cp, 'message'); f.engine.register(); assert.equal(f.engine.claim('delivery', 'competitor'), undefined);
  const done = exit(cp); cp.send('resume'); await done;
});
test('CLI Worker starts and receives a durable stop request', { timeout: 10000 }, async t => {
  const f = eventFixture(t), id = runtime.id();
  const cp = spawn(process.execPath, [fileURLToPath(new URL('../../src/main.js', import.meta.url)), 'worker', f.path, id], { windowsHide: true });
  t.after(() => cp.kill());
  let output = ''; const ready = new Promise<void>((resolve, reject) => {
    cp.stdout.on('data', chunk => { output += String(chunk); if (output.includes('RUNNING')) resolve(); }); cp.once('exit', code => { if (!output.includes('RUNNING')) reject(new Error(`CLI exited ${code}`)); });
  });
  await ready; f.engine.workerState(id, 'STOP_REQUESTED'); assert.equal(await exit(cp), 0);
  assert.equal(f.engine.status().workers.find(w => w.id === id)?.state, 'STOPPED');
});
