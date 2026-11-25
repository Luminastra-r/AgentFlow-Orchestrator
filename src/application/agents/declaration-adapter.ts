import { AgentResultSchema, CapabilityName, type AgentCapability, type AgentObservation, type AgentProfile, type AgentTaskResult, type AgentTaskSubmission, type AgentBinding } from '../../domain/agents/models.js';
import { ensure } from '../../domain/errors.js';
import type { AgentAdapter, AdapterSession } from '../../ports/agent-adapter.js';

/**
 * Declares the DSH adapter's capabilities so a plan can be created and approved
 * before any DSH process exists.
 *
 * It cannot execute anything: every execution method fails loudly. The durable
 * setup step only needs capability declarations, and the real
 * SessionProcessAdapter replaces this at run time. Keeping it in `src` (rather
 * than reusing a test fixture) means `agentflow plan` does not depend on the test
 * tree.
 */
export class ProfileDeclarationAdapter implements AgentAdapter {
  readonly id = 'deepseek-harness';
  readonly contractVersion = '1' as const;
  private readonly capabilities: readonly AgentCapability[] = CapabilityName.options.map(name => ({
    name, support: 'SUPPORTED' as const, version: '1',
    evidenceSource: 'LOCAL_POLICY' as const,
    evidence: 'Declared for durable setup; execution requires the real DSH adapter',
    limitations: [], runtimeVerified: false,
  }));

  async initialize(): Promise<readonly AgentCapability[]> { return this.capabilities; }
  describeCapabilities(): readonly AgentCapability[] { return this.capabilities; }
  private fail(): never { ensure(false, 'SETUP_ONLY_ADAPTER', 'The declaration adapter cannot execute; use the real DSH adapter'); }
  async createSession(_input: { cwd: string; profile: AgentProfile }): Promise<AdapterSession> { return this.fail(); }
  async getSession(_externalSessionId: string) { return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'declaration only' }; }
  async resumeSession(_input: { externalSessionId: string; cwd: string; profile: AgentProfile }): Promise<AdapterSession> { return this.fail(); }
  async closeSession(_externalSessionId: string) { return { confirmed: false, detail: 'declaration only' }; }
  async getSessionStatus(_externalSessionId: string) { return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'declaration only' }; }
  async submitTask(_input: { localDispatchId: string; internalSessionId: string; sessionId: string; connectionEpoch: number; binding: AgentBinding; prompt: string; timeoutMs: number }): Promise<AgentTaskSubmission> { return this.fail(); }
  async getTaskStatus(_localDispatchId: string) { return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'declaration only' }; }
  async getTaskResult(_localDispatchId: string): Promise<AgentTaskResult> {
    return AgentResultSchema.parse({ status: 'UNKNOWN', content: null, artifacts: [], summary: 'declaration only', usage: null, usageUnavailableReason: 'Declaration adapter', completedAt: null, quiescent: false, rawEvidenceIds: [] });
  }
  streamTaskEvents(_listener: (observation: AgentObservation, raw: unknown) => void) { return () => { }; }
  async cancelTask(_localDispatchId: string, _timeoutMs: number) { return { status: 'CANCEL_UNKNOWN' as const, detail: 'declaration only' }; }
  dispose(): void { }
}
