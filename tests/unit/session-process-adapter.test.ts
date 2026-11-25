import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { AgentObservation, AgentProfile } from '../../src/domain/agents/models.js';
import type { DshPermissionDecision } from '../../src/domain/agents/live-execution.js';
import type { AgentSessionScope, JsonRpcPeer } from '../../src/ports/agent-adapter.js';
import type { Runtime } from '../../src/ports/unit-of-work.js';
import { runtime as defaultRuntime } from '../../src/infrastructure/runtime.js';
import { SessionProcessAdapter } from '../../src/infrastructure/adapters/deepseek-harness/session-process-adapter.js';

const PROFILE = { defaultModel: 'fake/model', agentPreset: null, timeoutPolicy: { requestMs: 2000, cancelMs: 100 } } as unknown as AgentProfile;
const SCOPE_A: AgentSessionScope = { projectId: '11111111-1111-4111-8111-111111111111', planVersionId: '22222222-2222-4222-8222-222222222222', taskId: '33333333-3333-4333-8333-333333333333', attemptId: '44444444-4444-4444-8444-444444444444', executionGeneration: 1 };
const SCOPE_B: AgentSessionScope = { ...SCOPE_A, taskId: '55555555-5555-4555-8555-555555555555', attemptId: '66666666-6666-4666-8666-666666666666' };
const BINDING = { projectId: SCOPE_A.projectId, taskId: SCOPE_A.taskId, attemptId: SCOPE_A.attemptId, operationId: '77777777-7777-4777-8777-777777777777', planVersionId: SCOPE_A.planVersionId, executionGeneration: 1, idempotencyKey: 'idem-1' };
const clock: Runtime = { now: () => new Date().toISOString(), id: defaultRuntime.id, hash: defaultRuntime.hash };

/** Minimal in-memory ACP peer: it answers the standard methods the existing
 * adapter already uses and records which process received each credential. */
class MemoryPeer implements JsonRpcPeer {
  readonly sessionIds: string[] = [];
  closed = false;
  private requestId = 0;
  private readonly notifications = new Set<(method: string, params: unknown) => void>();
  private readonly responses = new Set<(id: string, result: unknown, error: boolean) => void>();
  private clientHandler: ((method: string, params: unknown) => Promise<unknown> | unknown) | undefined;
  constructor(readonly label: string) { }
  onNotification(listener: (method: string, params: unknown) => void) { this.notifications.add(listener); return () => { this.notifications.delete(listener); }; }
  onDisconnect() { return () => { }; }
  onResponse(listener: (id: string, result: unknown, error: boolean) => void) { this.responses.add(listener); return () => { this.responses.delete(listener); }; }
  onClientRequest(listener: (method: string, params: unknown) => Promise<unknown> | unknown) { this.clientHandler = listener; return () => { this.clientHandler = undefined; }; }
  notify() { }
  close() { this.closed = true; }
  askPermission(sessionId: string, toolCallId: string) { return this.clientHandler?.('session/request_permission', { sessionId, toolCall: { toolCallId } }); }
  private emit(method: string, params: unknown) { for (const listener of this.notifications) listener(method, params); }
  async request(method: string, params: unknown, _timeout: number, requestId?: string) {
    const p = (params ?? {}) as Record<string, unknown>, id = requestId ?? String(++this.requestId);
    if (method === 'initialize') return { protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: '0.2.2-rc.1' }, agentCapabilities: { sessionCapabilities: { close: {}, resume: {}, list: {} } } };
    if (method === 'session/new') {
      const sessionId = randomUUID();
      this.sessionIds.push(sessionId);
      return { sessionId, configOptions: [{ id: 'model', category: 'model', currentValue: 'fake/model', options: [{ group: 'fake', name: 'Fake', options: [{ value: 'fake/model', name: 'Fake' }] }] }] };
    }
    if (method === 'session/set_config_option') return { configOptions: [{ id: 'model', currentValue: (p as { value?: unknown }).value }] };
    if (method === 'session/prompt') {
      const sessionId = String((p as { sessionId?: unknown }).sessionId);
      this.emit('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
      for (const listener of this.responses) listener(id, { stopReason: 'end_turn' }, false);
      return { stopReason: 'end_turn' };
    }
    if (method === 'session/close') return {};
    if (method === 'session/list') return { sessions: [] };
    if (method === 'session/resume') return { configOptions: [{ id: 'model', currentValue: 'fake/model' }] };
    throw new Error(`UNSUPPORTED ${method}`);
  }
}

test('each Session gets its own worker process, gateway credential and dispatch attribution', async () => {
  const peers: MemoryPeer[] = [], credentials: (string | undefined)[] = [], closed: { sessionId: string; scope: AgentSessionScope | undefined }[] = [];
  const decisions: { sessionId: string; decision: DshPermissionDecision }[] = [];
  const adapter = new SessionProcessAdapter(input => {
    const peer = new MemoryPeer(`worker-${peers.length}`);
    peers.push(peer); credentials.push(input.credential?.value);
    return peer;
  }, clock, 2000, {
    credentialFor: scope => ({ name: 'AGENTFLOW_EGRESS_KEY', value: `egress_${scope.attemptId}` }),
    onSessionClosed: (sessionId, scope) => closed.push({ sessionId, scope }),
  }, 'REAL_DSH', { name: 'AGENTFLOW_EGRESS_KEY', value: 'egress_bootstrap' });
  const capabilities = await adapter.initialize();
  assert.ok(capabilities.some(capability => capability.name === 'session_creation' && capability.support === 'SUPPORTED'));
  assert.equal(adapter.contextProtocol, 'agentflow-real-context-v1');
  assert.equal(peers.length, 1, 'initialize creates the declared bootstrap transport');
  adapter.setPermissionPolicy(input => {
    const decision: DshPermissionDecision = { tool_kind: 'WRITE_FILE', tool_call_id: input.toolCallId, tool_name: 'write', command: null, path: '/w/src/model.ts', reason: 'test', outcome: 'allow_once', authorization_id: 'live-test' };
    decisions.push({ sessionId: input.sessionId, decision });
    return decision;
  });
  const a = await adapter.createSession({ cwd: tmpdir(), profile: PROFILE, scope: SCOPE_A });
  const b = await adapter.createSession({ cwd: tmpdir(), profile: PROFILE, scope: SCOPE_B });
  assert.notEqual(a.externalSessionId, b.externalSessionId);
  assert.equal(peers.length, 3, 'one bootstrap plus one process per Session');
  assert.equal(peers[1]!.sessionIds.length, 1); assert.equal(peers[2]!.sessionIds.length, 1);
  assert.notEqual(credentials[1], credentials[2], 'Session A cannot reuse Session B credential');
  assert.equal(credentials[1], `egress_${SCOPE_A.attemptId}`);
  assert.equal(credentials[2], `egress_${SCOPE_B.attemptId}`);

  const observed: AgentObservation[] = [];
  adapter.streamTaskEvents(observation => observed.push(observation));
  const dispatchA = randomUUID();
  const submission = await adapter.submitTask({ localDispatchId: dispatchA, internalSessionId: 'internal-a', sessionId: a.externalSessionId, connectionEpoch: 1, binding: BINDING, prompt: 'do the task', timeoutMs: 2000 });
  assert.equal(submission.status, 'ACKNOWLEDGED');
  assert.equal((await adapter.getTaskResult(dispatchA)).status, 'COMPLETION_CLAIM');
  assert.ok(observed.some(observation => observation.dispatchId === dispatchA && observation.eventType === 'AGENT_MESSAGE_RECEIVED'));
  await assert.rejects(adapter.submitTask({ localDispatchId: randomUUID(), internalSessionId: 'internal-x', sessionId: 'not-a-managed-session', connectionEpoch: 1, binding: BINDING, prompt: 'x', timeoutMs: 2000 }), /SESSION_PROCESS_MISSING|No managed Session process/i);

  const permission = await peers[1]!.askPermission(a.externalSessionId, 'call-1') as { outcome: { outcome: string; optionId?: string } };
  assert.equal(permission.outcome.outcome, 'selected');
  assert.equal(permission.outcome.optionId, 'allow-once');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.sessionId, a.externalSessionId);

  const closeA = await adapter.closeSession(a.externalSessionId);
  assert.equal(closeA.confirmed, true);
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.scope?.attemptId, SCOPE_A.attemptId);
  assert.equal((await adapter.getSession(b.externalSessionId)).status, 'OPEN');
  adapter.dispose();
  assert.ok(peers.every(peer => peer.closed));
});
