import test from 'node:test';
import assert from 'node:assert/strict';
import { States, transitionTask, type TaskStatus, TaskSchema } from '../../src/index.js';
import { unitTask, proofFor, now, hash } from '../fixtures/helpers.js';

// Independent acceptance list transcribed from the Phase 0 transition table.
const legal = new Set([
  'PENDING:READY', 'PENDING:BLOCKED', 'PENDING:PAUSED', 'PENDING:CANCELLED',
  'READY:DISPATCHING', 'READY:BLOCKED', 'READY:PAUSED', 'READY:CANCELLED',
  'DISPATCHING:RUNNING', 'DISPATCHING:BLOCKED', 'DISPATCHING:PAUSED', 'DISPATCHING:CANCELLED',
  'RUNNING:REVIEW', 'RUNNING:FAILED', 'RUNNING:BLOCKED', 'RUNNING:PAUSED', 'RUNNING:CANCELLED',
  'REVIEW:COMPLETED', 'REVIEW:FAILED', 'REVIEW:BLOCKED', 'REVIEW:PAUSED', 'REVIEW:CANCELLED',
  'BLOCKED:PENDING', 'BLOCKED:READY', 'BLOCKED:PAUSED', 'BLOCKED:CANCELLED',
  'PAUSED:PENDING', 'PAUSED:READY', 'PAUSED:BLOCKED', 'PAUSED:CANCELLED',
  'FAILED:PENDING', 'FAILED:READY', 'FAILED:BLOCKED', 'FAILED:PAUSED', 'FAILED:CANCELLED',
]);
const ctx = { active: true, dependenciesSatisfied: true, epoch: 1, now };
for (const from of States) for (const to of States) test(`state ${from} -> ${to}: ${legal.has(`${from}:${to}`) ? 'allowed' : 'rejected'}`, () => {
  const task = unitTask(from), proof = proofFor(task);
  if (legal.has(`${from}:${to}`)) {
    const next = transitionTask(task, to, 'explicit test decision', proof, ctx);
    assert.equal(next.status, to); assert.equal(next.rowVersion, task.rowVersion + 1); assert.equal(task.status, from);
  } else assert.throws(() => transitionTask(task, to, 'forbidden', proof, ctx), /forbidden/);
});

const guardCases: readonly [string, TaskStatus, TaskStatus, (task: ReturnType<typeof unitTask>) => void][] = [
  ['dependencies', 'PENDING', 'READY', task => assert.throws(() => transitionTask(task, 'READY', 'ready', proofFor(task), { ...ctx, dependenciesSatisfied: false }), /Predecessors/)],
  ['inactive plan', 'PENDING', 'READY', task => assert.throws(() => transitionTask(task, 'READY', 'ready', proofFor(task), { ...ctx, active: false }), /active/)],
  ['dispatch reservation and lock', 'READY', 'DISPATCHING', task => assert.throws(() => transitionTask(task, 'DISPATCHING', 'dispatch', {}, ctx), /required/)],
  ['ack identity', 'DISPATCHING', 'RUNNING', task => assert.throws(() => transitionTask(task, 'RUNNING', 'start', {}, ctx), /receipt/)],
  ['retry authorization', 'FAILED', 'READY', task => assert.throws(() => transitionTask(task, 'READY', 'retry', { quiescent: true }, ctx), /authorization/)],
  ['unconfirmed cancellation', 'RUNNING', 'CANCELLED', task => assert.throws(() => transitionTask(task, 'CANCELLED', 'cancel', {}, ctx), { code: 'NOT_QUIESCENT' })],
  ['unresolved block', 'BLOCKED', 'READY', task => assert.throws(() => transitionTask(task, 'READY', 'resume', { quiescent: true }, ctx), /confirmed/)],
  ['missing completion fact', 'RUNNING', 'REVIEW', task => assert.throws(() => transitionTask(task, 'REVIEW', 'review', {}, ctx), /claim/)],
];
for (const [name, from, , verify] of guardCases) test(`guard rejects ${name}`, () => verify(unitTask(from)));
test('self reported completion reaches REVIEW and cannot bypass artifact/acceptance', () => {
  const task = unitTask('RUNNING');
  const review = transitionTask(task, 'REVIEW', 'Agent claim only', { completionClaim: true }, ctx);
  assert.equal(review.status, 'REVIEW'); assert.equal(review.submission, null);
  assert.throws(() => transitionTask(review, 'COMPLETED', 'claim', proofFor(task), ctx), /required/);
});
test('failed, absent, duplicate checks and wrong snapshot cannot complete', () => {
  const task = unitTask('REVIEW'), p = proofFor(task); assert.ok(p.acceptance);
  for (const acceptance of [
    { ...p.acceptance, checks: [] },
    { ...p.acceptance, checks: [{ checkId: 'test', passed: false, evidenceId: task.id }] },
    { ...p.acceptance, checks: [...p.acceptance.checks, ...p.acceptance.checks] },
    { ...p.acceptance, snapshotDigest: 'b'.repeat(64) },
    { ...p.acceptance, reviewerVerdict: 'FAIL' as const },
  ]) assert.throws(() => transitionTask(task, 'COMPLETED', 'accept', { acceptance }, ctx));
});
test('required reviewer, execution epoch and lease are enforced', () => {
  const t = unitTask('REVIEW'), p = proofFor(t);
  const task = TaskSchema.parse({ ...t, spec: { ...t.spec, reviewerRequired: true } });
  assert.throws(() => transitionTask(task, 'COMPLETED', 'accept', p, ctx), /review/);
  assert.throws(() => transitionTask(t, 'COMPLETED', 'accept', p, { ...ctx, epoch: 2 }), /identity/);
  assert.throws(() => transitionTask(t, 'COMPLETED', 'accept', p, { ...ctx, now: '2026-11-04T12:00:00.000Z' }), /identity/);
});
test('passing evidence does not imply the execution has actually stopped', () => {
  const task = unitTask('REVIEW');
  assert.throws(() => transitionTask(task, 'COMPLETED', 'evidence alone', { acceptance: proofFor(task).acceptance }, ctx), { code: 'NOT_QUIESCENT' });
});
test('strict schemas reject unknown properties and malformed core data', () => {
  assert.throws(() => TaskSchema.parse({ ...unitTask('PENDING'), arbitrary: true }));
  assert.throws(() => TaskSchema.parse({ ...unitTask('PENDING'), id: 'not-id' }));
  assert.throws(() => TaskSchema.parse({ ...unitTask('PENDING'), updatedAt: '2026-11-02T20:00:00+08:00' }));
  assert.equal(hash.length, 64);
});
