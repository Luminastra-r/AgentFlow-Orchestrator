import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyFixture } from '../fixtures/phase3b2a-autonomy-fixture.js';

test('A2/C1: a max_tokens turn continues in the same Session and the original Task Gate accepts', { timeout: 120000 }, async t => {
  const f = await autonomyFixture(t, { tasks: [{ key: 'files' }], maxTokensPrompts: 1, minimumModelInvocations: 3, repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 1, maxAttemptsPerTask: 1 } });
  f.start();
  await f.waitIdle(() => f.status().completedTaskIds.length === 1, 60000);
  const task = f.core.tasks(f.version.id)[0]!;
  assert.equal(task.status, 'COMPLETED');
  assert.ok(task.acceptanceId);

  const sessions = f.agents.store.atomic(tx => tx.agentList('agent_sessions'));
  assert.equal(sessions.length, 1, 'continuation reused exactly one Builder Session');
  assert.equal(sessions[0]!.status, 'CLOSED');
  const attempts = f.kernel.store.atomic(tx => tx.list('task_attempts'));
  assert.equal(attempts.length, 1, 'continuation did not create another Attempt');
  assert.equal(attempts[0]!.executionGeneration, 1);
  const dispatches = f.agents.store.atomic(tx => tx.agentList('agent_dispatches'));
  assert.equal(dispatches.length, 2, 'two prompts in the same Attempt');
  assert.equal(new Set(dispatches.map(dispatch => dispatch.sessionId)).size, 1, 'both prompts used the same Session');
  assert.ok(dispatches.every(dispatch => dispatch.transportStatus === 'SETTLED' && dispatch.result?.status === 'COMPLETION_CLAIM'));
  assert.match(dispatches[0]!.result!.summary, /max_tokens/);
  assert.match(dispatches[1]!.result!.summary, /end_turn/);

  const records = f.kernel.store.atomic(tx => tx.list('evidence_records'));
  const directives = records.filter(record => record.evidenceType === 'CONTINUATION_DIRECTIVE');
  assert.equal(directives.length, 1);
  const directive = f.evidence.inspect(directives[0]!).content as { stopReason: string; missingOutputs: string[]; completedArtifacts: unknown[]; instructions: string[] };
  assert.equal(directive.stopReason, 'max_tokens');
  assert.deepEqual(directive.missingOutputs, ['processed files']);
  assert.deepEqual(directive.completedArtifacts, []);
  assert.ok(directive.instructions.some(text => /Do not redo writes/i.test(text)));
  assert.equal(records.filter(record => record.evidenceType === 'AUTONOMY_REPAIR').length, 0, 'continuation is not a repair');
  const gates = f.kernel.store.atomic(tx => tx.list('execution_gate_results'));
  assert.ok(gates.some(gate => gate.status === 'ACCEPTED'));
  assert.deepEqual(f.status().continuation, { rounds: 1, stalled: 0, lastStopReason: 'end_turn' });
});
