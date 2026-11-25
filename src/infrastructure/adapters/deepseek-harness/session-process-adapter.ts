import { AgentResultSchema, type AgentCapability, type AgentObservation, type AgentProfile, type AgentTaskResult, type AgentTaskSubmission } from '../../../domain/agents/models.js';
import type { DshPermissionDecision } from '../../../domain/agents/live-execution.js';
import { ensure } from '../../../domain/errors.js';
import type { AgentAdapter, AdapterSession, AgentSessionScope, JsonRpcPeer } from '../../../ports/agent-adapter.js';
import type { Runtime } from '../../../ports/unit-of-work.js';
import { DeepSeekHarnessAdapter, type PermissionObservationContext, type PermissionToolObservation } from './adapter.js';

export interface SessionProcessSpawnInput {
  readonly cwd: string;
  readonly credential?: { name: string; value: string };
  readonly scope?: AgentSessionScope;
}
export interface SessionProcessHooks {
  /** Issue the trusted per-Session gateway credential for this exact Attempt. */
  credentialFor?(scope: AgentSessionScope): { name: string; value: string } | undefined;
  onSessionCreated?(externalSessionId: string, scope: AgentSessionScope | undefined): void;
  /** Revoke the Session credential after a confirmed close. */
  onSessionClosed?(externalSessionId: string, scope: AgentSessionScope | undefined): void;
}

interface Worker {
  readonly peer: JsonRpcPeer;
  readonly adapter: DeepSeekHarnessAdapter;
  readonly scope: AgentSessionScope | undefined;
  readonly unsubscribe: () => void;
  sessionId: string | null;
  closed: boolean;
}

/** One managed DSH subprocess per ACP Session. It reuses the existing
 * DeepSeekHarnessAdapter, AgentOrchestrator and Session lifecycle; it is not a
 * second worker registry or task queue. The bootstrap transport is created by
 * the Host only so assembly and health probes have a declared peer. */
export class SessionProcessAdapter implements AgentAdapter {
  /** Same registered adapter type as the single-process DSH adapter so existing
   * approved Agent Profiles keep their contract; only the transport differs. */
  readonly id = 'deepseek-harness';
  readonly contractVersion = '1' as const;
  private readonly workers = new Map<string, Worker>();
  private readonly byDispatch = new Map<string, Worker>();
  private readonly listeners = new Set<(observation: AgentObservation, raw: unknown) => void>();
  private capabilities: AgentCapability[] = [];
  private probe: Worker | null = null;
  private policy: ((input: { sessionId: string; toolCallId: string; observed: PermissionToolObservation | null }) => DshPermissionDecision) | undefined;
  private observer: ((decision: DshPermissionDecision, context: PermissionObservationContext) => void) | undefined;
  constructor(
    private readonly spawn: (input: SessionProcessSpawnInput) => JsonRpcPeer | Promise<JsonRpcPeer>,
    private readonly runtime: Runtime,
    private readonly requestMs: number,
    private readonly hooks: SessionProcessHooks = {},
    private readonly transportKind: 'REAL_DSH' | 'TEST_PEER' = 'REAL_DSH',
    private readonly bootstrapCredential?: { name: string; value: string },
  ) { }
  get contextProtocol(): 'agentflow-real-context-v1' | 'agentflow-fake-context-v1' | undefined {
    if (!this.capabilities.length) return undefined;
    return this.transportKind === 'REAL_DSH' ? 'agentflow-real-context-v1' : 'agentflow-fake-context-v1';
  }
  get structuredContextProtocol(): 'agentflow-fake-context-v1' | undefined { return this.transportKind === 'REAL_DSH' ? undefined : 'agentflow-fake-context-v1'; }
  get workerCount(): number { return this.workers.size; }
  /** The bootstrap peer is a real DSH process; it is never used for a Session. */
  transportBinding(): JsonRpcPeer {
    ensure(this.probe, 'SESSION_PROCESS_PROBE', 'Session process adapter must be initialized before transport binding');
    return this.probe.peer;
  }
  async initialize(): Promise<readonly AgentCapability[]> {
    ensure(!this.probe, 'SESSION_PROCESS_INITIALIZED', 'Session process adapter is already initialized');
    const worker = await this.open(process.cwd(), this.bootstrapCredential, undefined);
    try {
      this.capabilities = await worker.adapter.initialize();
      this.probe = worker;
      return this.capabilities;
    }
    catch (error) {
      worker.adapter.dispose();
      throw error;
    }
  }
  describeCapabilities(): readonly AgentCapability[] { return this.capabilities; }
  setPermissionPolicy(policy: ((input: { sessionId: string; toolCallId: string; observed: PermissionToolObservation | null }) => DshPermissionDecision) | undefined): void {
    this.policy = policy;
    for (const worker of this.workers.values()) worker.adapter.setPermissionPolicy(policy);
  }
  setPermissionObserver(observer: ((decision: DshPermissionDecision, context: PermissionObservationContext) => void) | undefined): void {
    this.observer = observer;
    for (const worker of this.workers.values()) worker.adapter.setPermissionObserver(observer);
  }
  private async open(cwd: string, credential: { name: string; value: string } | undefined, scope: AgentSessionScope | undefined): Promise<Worker> {
    const peer = await this.spawn({ cwd, ...(credential ? { credential } : {}), ...(scope ? { scope } : {}) });
    const adapter = new DeepSeekHarnessAdapter(peer, this.runtime, this.requestMs, this.transportKind);
    adapter.setPermissionPolicy(this.policy);
    adapter.setPermissionObserver(this.observer);
    const unsubscribe = adapter.streamTaskEvents((observation, raw) => { for (const listener of this.listeners) listener(observation, raw); });
    return { peer, adapter, scope, unsubscribe, sessionId: null, closed: false };
  }
  async createSession(input: { cwd: string; profile: AgentProfile; scope?: AgentSessionScope }): Promise<AdapterSession> {
    const credential = input.scope ? this.hooks.credentialFor?.(input.scope) : undefined;
    const worker = await this.open(input.cwd, credential, input.scope);
    try {
      await worker.adapter.initialize();
      const session = await worker.adapter.createSession({ cwd: input.cwd, profile: input.profile });
      worker.sessionId = session.externalSessionId;
      this.workers.set(session.externalSessionId, worker);
      this.hooks.onSessionCreated?.(session.externalSessionId, input.scope);
      return session;
    }
    catch (error) {
      worker.unsubscribe();
      worker.adapter.dispose();
      throw error;
    }
  }
  async resumeSession(input: { externalSessionId: string; cwd: string; profile: AgentProfile }): Promise<AdapterSession> {
    const worker = this.workers.get(input.externalSessionId);
    ensure(worker, 'SESSION_PROCESS_RESUME', 'No managed Session process owns this identity');
    return worker.adapter.resumeSession(input);
  }
  async getSession(externalSessionId: string) {
    const worker = this.workers.get(externalSessionId);
    if (!worker) return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'No managed Session process owns this identity' };
    return worker.adapter.getSession(externalSessionId);
  }
  getSessionStatus(externalSessionId: string) { return this.getSession(externalSessionId); }
  async probeSession(externalSessionId: string, signal: AbortSignal) {
    const worker = this.workers.get(externalSessionId);
    if (!worker) return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const };
    return worker.adapter.probeSession(externalSessionId, signal);
  }
  async probeHealth(): Promise<'HEALTHY' | 'UNAVAILABLE' | 'UNKNOWN'> {
    if (!this.capabilities.length) return 'UNKNOWN';
    if (this.probe && this.probe.adapter.processExit?.closed) return 'UNAVAILABLE';
    for (const worker of this.workers.values()) if ((await worker.adapter.probeHealth()) === 'UNAVAILABLE') return 'UNAVAILABLE';
    return 'HEALTHY';
  }
  async closeSession(externalSessionId: string) {
    const worker = this.workers.get(externalSessionId);
    if (!worker) return { confirmed: false, detail: 'No managed Session process owns this identity' };
    if (worker.closed) return { confirmed: true, detail: 'Previously observed successful session/close' };
    const result = await worker.adapter.closeSession(externalSessionId);
    if (result.confirmed && !worker.closed) {
      worker.closed = true;
      this.hooks.onSessionClosed?.(externalSessionId, worker.scope);
    }
    return result;
  }
  async submitTask(input: Parameters<AgentAdapter['submitTask']>[0]): Promise<AgentTaskSubmission> {
    const worker = this.workers.get(input.sessionId);
    ensure(worker, 'SESSION_PROCESS_MISSING', 'No managed Session process owns this Session identity');
    const result = await worker.adapter.submitTask(input);
    this.byDispatch.set(input.localDispatchId, worker);
    return result;
  }
  async getTaskStatus(localDispatchId: string) {
    const worker = this.byDispatch.get(localDispatchId);
    return worker ? worker.adapter.getTaskStatus(localDispatchId) : { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'No managed Session process owns this dispatch' };
  }
  async getTaskResult(localDispatchId: string): Promise<AgentTaskResult> {
    const worker = this.byDispatch.get(localDispatchId);
    return worker ? worker.adapter.getTaskResult(localDispatchId)
      : AgentResultSchema.parse({ status: 'UNKNOWN', content: null, artifacts: [], summary: 'No managed Session process owns this dispatch', usage: null, usageUnavailableReason: 'No correlated worker', completedAt: null, quiescent: false, rawEvidenceIds: [] });
  }
  streamTaskEvents(listener: (observation: AgentObservation, raw: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  async cancelTask(localDispatchId: string, timeoutMs: number) {
    const worker = this.byDispatch.get(localDispatchId);
    return worker ? worker.adapter.cancelTask(localDispatchId, timeoutMs) : { status: 'CANCEL_UNKNOWN' as const, detail: 'No managed Session process owns this dispatch' };
  }
  dispose(): void {
    for (const worker of this.workers.values()) { worker.unsubscribe(); worker.adapter.dispose(); }
    this.workers.clear(); this.byDispatch.clear(); this.listeners.clear();
    if (this.probe) { this.probe.unsubscribe(); this.probe.adapter.dispose(); this.probe = null; }
  }
}
