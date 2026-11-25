import { z } from 'zod';
import { CapabilitySchema, AgentResultSchema, BindingSchema, type AgentCapability, type AgentObservation, type AgentTaskResult, type AgentProfile, type AgentTaskSubmission } from '../../../domain/agents/models.js';
import { DshPermissionDecisionSchema, type DshPermissionDecision } from '../../../domain/agents/live-execution.js';
import { AdapterError, type AgentAdapter, type JsonRpcPeer, type AdapterSession } from '../../../ports/agent-adapter.js';
import type { Runtime } from '../../../ports/unit-of-work.js';
import { ensure } from '../../../domain/errors.js';
export const DSH_COMMIT = 'fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159';
const source = `https://github.com/deepseek-ai/deepseek-harness/blob/${DSH_COMMIT}/packages/acp/acp/README.md`;
type PromptInput = Parameters<AgentAdapter['submitTask']>[0];
type ToolObservation = { title?: string | undefined; rawInput?: unknown; sequence: number; sessionUpdate: 'tool_call' | 'tool_call_update' };
/** Metadata handed to a trusted permission policy; the receive sequence stays host-side. */
export type PermissionToolObservation = { title?: string | undefined; rawInput?: unknown };
export type PermissionObservationContext = {
    sessionId: string;
    /** Receive sequence of the tool update already delivered before this permission request. */
    toolUpdateSequence: number | null;
    /** Last AgentFlow-received ACP update sequence when the permission request arrived. */
    sequenceAtPermission: number | null;
    ordering: 'TOOL_UPDATE_BEFORE_PERMISSION' | 'PERMISSION_WITHOUT_OBSERVED_TOOL_UPDATE';
};
type Flight = {
    input: PromptInput;
    result: AgentTaskResult | null;
    messages: string[];
    artifacts: {
        uri: string;
        claimedHash: string | null;
    }[];
    tools: Map<string, string>;
    toolObservations: Map<string, ToolObservation>;
    sequence: number;
    activityObserved: boolean;
    wireBytes: number;
    uncertain: boolean;
    contextOccupancyObserved: boolean;
};
export class DeepSeekHarnessAdapter implements AgentAdapter {
    readonly id = 'deepseek-harness';
    readonly contractVersion = '1' as const;
    private capabilities: AgentCapability[] = [];
    private fakeContext = false;
    private handshake: { name: string; version: string; sessionList: boolean; sessionResume: boolean; sessionClose: boolean } | null = null;
    /** A test-peer extension, never inferred from standard ACP/DSH capabilities. */
    get structuredContextProtocol(): 'agentflow-fake-context-v1' | undefined { return this.fakeContext ? 'agentflow-fake-context-v1' : undefined; }
    /** The host declares a real installed runtime out-of-band; ACP initialize does not identify it. */
    get contextProtocol(): 'agentflow-fake-context-v1' | 'agentflow-real-context-v1' | undefined {
        if (!this.capabilities.length)
            return undefined;
        return this.transportKind === 'REAL_DSH' ? 'agentflow-real-context-v1' : this.fakeContext ? 'agentflow-fake-context-v1' : undefined;
    }
    get runtimeInfo() { return this.handshake ? { ...this.handshake } : null; }
    get usageObservability() { return { acpUsageIsContextOccupancyOnly: true as const, billableTokensAvailable: false as const, providerRequestIdAvailable: false as const, billingStatus: 'UNKNOWN' as const }; }
    get processExit() { return Reflect.get(this.peer, 'exitInfo') as {code:number|null;signal:string|null;reason:string;closed:boolean} | undefined; }
    private permissionPolicy: ((input: { sessionId: string; toolCallId: string; observed: PermissionToolObservation | null }) => DshPermissionDecision) | undefined;
    private permissionObserver: ((decision: DshPermissionDecision, context: PermissionObservationContext) => void) | undefined;
    private readonly sessionCwds = new Map<string, string>();
    private readonly sessions = new Map<string, 'OPEN' | 'CLOSED' | 'UNKNOWN'>();
    private readonly tasks = new Map<string, Flight>();
    private readonly listeners = new Set<(e: AgentObservation, raw: unknown) => void>();
    private readonly unsubscribe: (() => void)[] = [];
    private readonly sessionProofs = new Map<string, {
        raw: unknown;
        method: string;
    }>();
    constructor(private readonly peer: JsonRpcPeer, private readonly runtime: Runtime, private readonly requestMs = 30000, readonly transportKind: 'REAL_DSH' | 'TEST_PEER' = 'TEST_PEER') {
        this.unsubscribe.push(peer.onNotification((method, params) => this.notification(method, params)), peer.onResponse((id, result, error) => {
            const f = this.tasks.get(id);
            if (f)
                this.response(f, result, error);
        }), peer.onDisconnect((info) => {
            for (const f of this.tasks.values())
                if (!f.result) {
                    f.uncertain = true;
                    this.emit(f, 'AGENT_DISCONNECTED', 'transport/disconnected', { transportReason: info?.reason ?? 'STREAM', exitCode: info?.code ?? null, exitSignal: info?.signal ?? null }, 'LOCAL_RECEIVE_ORDER');
                }
            for (const id of this.sessions.keys())
                if (this.sessions.get(id) !== 'CLOSED')
                    this.sessions.set(id, 'UNKNOWN');
        }));
        if (typeof peer.onClientRequest === 'function')
            this.unsubscribe.push(peer.onClientRequest((method, params) => this.clientRequest(method, params)));
    }
    /** The trusted host supplies this policy; without it every permission request is cancelled. */
    setPermissionPolicy(policy: ((input: { sessionId: string; toolCallId: string; observed: PermissionToolObservation | null }) => DshPermissionDecision) | undefined) { this.permissionPolicy = policy; }
    setPermissionObserver(observer: ((decision: DshPermissionDecision, context: PermissionObservationContext) => void) | undefined) { this.permissionObserver = observer; }
    private clientRequest(method: string, params: unknown) {
        if (method !== 'session/request_permission')
            throw new AdapterError('UNSUPPORTED', `Unsupported agent-initiated method: ${method}`);
        const parsed = z.object({ sessionId: z.string(), toolCall: z.object({ toolCallId: z.string() }).passthrough() }).parse(params);
        const flight = [...this.tasks.values()].reverse().find(f => f.input.sessionId === parsed.sessionId && !f.result), observed = flight?.toolObservations.get(parsed.toolCall.toolCallId) ?? null;
        if (!this.permissionPolicy)
            return { outcome: { outcome: 'cancelled' } };
        const decision = this.permissionPolicy({ sessionId: parsed.sessionId, toolCallId: parsed.toolCall.toolCallId, observed: observed ? { title: observed.title, rawInput: observed.rawInput } : null });
        this.permissionObserver?.({ ...DshPermissionDecisionSchema.parse(decision) }, {
            sessionId: parsed.sessionId,
            toolUpdateSequence: observed && observed.sequence > 0 ? observed.sequence : null,
            sequenceAtPermission: flight?.sequence ?? null,
            ordering: observed && observed.sequence > 0 ? 'TOOL_UPDATE_BEFORE_PERMISSION' : 'PERMISSION_WITHOUT_OBSERVED_TOOL_UPDATE',
        });
        return { outcome: { outcome: 'selected', optionId: decision.outcome === 'allow_once' ? 'allow-once' : 'reject-once' } };
    }
    async initialize() {
        const raw = await this.peer.request('initialize', { protocolVersion: 1, clientInfo: { name: 'agentflow-orchestrator', version: '0.1.0' }, clientCapabilities: {} }, this.requestMs);
        const h = z.object({ protocolVersion: z.literal(1), agentInfo: z.object({ name: z.literal('deepseek-harness-acp'), version: z.string() }), agentCapabilities: z.object({ experimental: z.record(z.string(),z.unknown()).optional(), sessionCapabilities: z.object({ resume: z.object({}).optional(), close: z.object({}).optional(), list: z.object({}).optional() }).optional() }).optional() }).parse(raw);
        this.fakeContext = h.agentInfo.version === '0.0.1' && h.agentCapabilities?.experimental?.['agentflow/fake-context-v1'] === true;
        this.handshake = { name: h.agentInfo.name, version: h.agentInfo.version, sessionList: !!h.agentCapabilities?.sessionCapabilities?.list, sessionResume: !!h.agentCapabilities?.sessionCapabilities?.resume, sessionClose: !!h.agentCapabilities?.sessionCapabilities?.close };
        const statuses: Record<AgentCapability['name'], AgentCapability['support']> = { session_creation: 'SUPPORTED', session_resume: this.handshake.sessionResume ? 'SUPPORTED' : 'UNSUPPORTED', session_close: this.handshake.sessionClose ? 'SUPPORTED' : 'UNSUPPORTED', task_submission: 'SUPPORTED', event_streaming: 'SUPPORTED', task_status_query: this.handshake.sessionList ? 'PARTIAL' : 'PARTIAL', task_result_query: 'PARTIAL', task_cancellation: 'PARTIAL', model_selection: 'PARTIAL', agent_preset_selection: 'UNSUPPORTED', usage_reporting: 'UNSUPPORTED', operation_reconciliation: 'PARTIAL', artifact_export: 'PARTIAL', execution_log_export: 'PARTIAL', event_replay: 'UNSUPPORTED', idempotent_submission: 'UNSUPPORTED' };
        this.capabilities = Object.entries(statuses).map(([name, support]) => CapabilitySchema.parse({ name, support, version: '1', evidenceSource: ['session_resume', 'session_close'].includes(name) ? 'HANDSHAKE' : 'OFFICIAL_SOURCE', evidence: source, runtimeVerified: this.transportKind !== 'REAL_DSH' ? false : ['session_resume', 'session_close'].includes(name) ? !!h.agentCapabilities?.sessionCapabilities?.[name === 'session_resume' ? 'resume' : 'close'] : false, limitations: [
                name === 'task_cancellation' ? 'session/cancel is a notification; await cancelled prompt or successful close' :
                    name === 'usage_reporting' ? 'usage_update is context occupancy, not billable token usage' :
                        name === 'model_selection' ? 'Only advertised per-session opaque config values; no preset or per-task private field' :
                            ['task_status_query', 'task_result_query', 'operation_reconciliation'].includes(name) ? 'Local observations only; no independent remote task query after response loss' + (this.handshake!.sessionList ? '; session/list enumerates inactive persisted sessions only' : '') :
                                name === 'event_replay' ? 'session/resume does not replay historical updates' :
                                    name === 'agent_preset_selection' ? 'ACP newSession source explicitly has no preset composition' :
                                        ['session_resume', 'session_close'].includes(name) ? 'Advertised by initialize handshake; operational lifecycle observed separately' :
                                        'Documented/source-checked only; verify against the declared installed runtime'
            ] }));
        return this.capabilities;
    }
    private markVerified(names: AgentCapability['name'][], source: AgentCapability['evidenceSource']) {
        if (this.transportKind !== 'REAL_DSH')
            return;
        const verified = 'Observed on the declared DSH ACP transport in this AgentFlow process';
        this.capabilities = this.capabilities.map(c => names.includes(c.name) ? CapabilitySchema.parse({ ...c, runtimeVerified: true, evidenceSource: source, limitations: [verified] }) : c);
    }
    transportBinding() { return this.peer; }
    describeCapabilities() { return this.capabilities; }
    private require(name: AgentCapability['name']) {
        const c = this.capabilities.find(c => c.name === name);
        if (!c || ['UNKNOWN', 'UNSUPPORTED'].includes(c.support))
            throw new AdapterError('UNSUPPORTED', `Capability unavailable: ${name}`);
    }
    private async configure(raw: unknown, profile: AgentProfile): Promise<AdapterSession> {
        const result = z.object({ sessionId: z.string().min(1).optional(), configOptions: z.array(z.unknown()).optional() }).parse(raw);
        let configuration: unknown = raw;
        if (profile.defaultModel) {
            const options = z.array(z.object({ id: z.string(), category: z.string().optional(), currentValue: z.unknown(), options: z.array(z.unknown()).optional() })).parse(result.configOptions ?? []), model = options.find(o => o.category === 'model');
            if (!model)
                throw new AdapterError('UNSUPPORTED', 'Session does not advertise model selection');
            const values = (items: unknown[]): string[] => items.flatMap(x => { const p = z.object({ value: z.string().optional(), options: z.array(z.unknown()).optional() }).parse(x); return [...(p.value ? [p.value] : []), ...values(p.options ?? [])]; });
            if (!values(model.options ?? []).includes(profile.defaultModel))
                throw new AdapterError('UNSUPPORTED', 'Requested opaque model value is not advertised');
            configuration = await this.peer.request('session/set_config_option', { sessionId: result.sessionId, configId: model.id, value: profile.defaultModel }, profile.timeoutPolicy.requestMs);
            const applied = z.object({ configOptions: z.array(z.object({ id: z.string(), currentValue: z.unknown() })) }).parse(configuration);
            ensure(applied.configOptions.some(o => o.id === model.id && o.currentValue === profile.defaultModel), 'MODEL_MISMATCH', 'Peer did not apply requested model');
        }
        if (!result.sessionId)
            throw new AdapterError('PROTOCOL_ERROR', 'No session identity');
        this.sessions.set(result.sessionId, 'OPEN');
        return { externalSessionId: result.sessionId, configuration };
    }
    async createSession(input: {
        cwd: string;
        profile: AgentProfile;
    }) {
        this.require('session_creation');
        if (input.profile.agentPreset)
            throw new AdapterError('UNSUPPORTED', 'DSH ACP has no agent preset selector');
        const raw = await this.peer.request('session/new', { cwd: input.cwd, mcpServers: [] }, input.profile.timeoutPolicy.requestMs), id = z.object({ sessionId: z.string() }).parse(raw).sessionId;
        try {
            const session = await this.configure(raw, input.profile);
            this.sessionProofs.set(id, { raw, method: 'session/new' });
            this.sessionCwds.set(id, input.cwd);
            this.markVerified(['session_creation'], 'LOCAL_OBSERVATION');
            return session;
        }
        catch (error) {
            await this.closeSession(id);
            throw error;
        }
    }
    async resumeSession(input: {
        externalSessionId: string;
        cwd: string;
        profile: AgentProfile;
    }) {
        this.require('session_resume');
        if (input.profile.agentPreset)
            throw new AdapterError('UNSUPPORTED', 'DSH ACP has no preset selector');
        const raw = z.record(z.string(), z.unknown()).parse(await this.peer.request('session/resume', { sessionId: input.externalSessionId, cwd: input.cwd, mcpServers: [] }, input.profile.timeoutPolicy.requestMs));
        const session = await this.configure({ ...raw, sessionId: input.externalSessionId }, input.profile);
        this.sessionProofs.set(input.externalSessionId, { raw, method: 'session/resume' });
        this.sessionCwds.set(input.externalSessionId, input.cwd);
        this.markVerified(['session_resume'], 'LOCAL_OBSERVATION');
        return session;
    }
    async getSession(id: string) { return { status: this.sessions.get(id) ?? 'UNKNOWN', source: 'LOCAL_OBSERVATION' as const, limitation: 'No native session status endpoint; resume does not restore in-flight prompt or replay history' }; }
    getSessionStatus(id: string) { return this.getSession(id); }
    /** Remote query only where the handshake advertised session/list; active sessions are not listed. */
    async probeSession(id: string, signal: AbortSignal) {
        const local = this.sessions.get(id) ?? 'UNKNOWN', cwd = this.sessionCwds.get(id);
        if (!this.handshake?.sessionList || !cwd)
            return { status: local, source: 'LOCAL_OBSERVATION' as const };
        try {
            const listed = z.object({ sessions: z.array(z.object({ sessionId: z.string(), cwd: z.string().optional() })) }).parse(await this.peer.request('session/list', { cwd }, this.requestMs));
            if (signal.aborted)
                return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const };
            return listed.sessions.some(s => s.sessionId === id) ? { status: 'CLOSED' as const, source: 'REMOTE_QUERY' as const } : { status: local === 'OPEN' ? 'OPEN' as const : 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const };
        }
        catch {
            return { status: 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const };
        }
    }
    async probeHealth() {
        if (this.processExit?.closed)
            return 'UNAVAILABLE' as const;
        if (this.transportKind !== 'REAL_DSH')
            return 'UNKNOWN' as const;
        return this.capabilities.length ? 'HEALTHY' as const : 'UNKNOWN' as const;
    }
    async closeSession(id: string) {
        this.require('session_close');
        if (this.sessions.get(id) === 'CLOSED')
            return { confirmed: true, detail: 'Previously observed successful session/close' };
        try {
            z.object({}).parse(await this.peer.request('session/close', { sessionId: id }, this.requestMs));
            this.sessions.set(id, 'CLOSED');
            this.markVerified(['session_close'], 'LOCAL_OBSERVATION');
            return { confirmed: true, detail: 'Observed successful ACP session/close response; real OS isolation not runtime-verified' };
        }
        catch {
            this.sessions.set(id, 'UNKNOWN');
            return { confirmed: false, detail: 'Session close outcome unknown' };
        }
    }
    async submitTask(input: PromptInput): Promise<AgentTaskSubmission> {
        this.require('task_submission');
        BindingSchema.parse(input.binding);
        if (this.tasks.has(input.localDispatchId))
            throw new AdapterError('UNKNOWN', 'Prompt already submitted; remote submit is not idempotent');
        if (this.sessions.get(input.sessionId) !== 'OPEN')
            throw new AdapterError('REJECTED', 'Session is not locally open');
        if ([...this.tasks.values()].some(f => f.input.sessionId === input.sessionId && !f.result))
            throw new AdapterError('REJECTED', 'Only one prompt per session');
        const flight: Flight = { input, result: null, messages: [], artifacts: [], tools: new Map(), toolObservations: new Map(), sequence: 0, activityObserved: false, wireBytes: 0, uncertain: false, contextOccupancyObserved: false };
        this.tasks.set(input.localDispatchId, flight);
        const proof = this.sessionProofs.get(input.sessionId);
        if (proof)
            this.emit(flight, proof.method === 'session/new' ? 'AGENT_SESSION_CREATED' : 'AGENT_RECONNECTED', proof.method, proof.raw, 'LOCAL_RECEIVE_ORDER');
        try {
            await this.peer.request('session/prompt', { sessionId: input.sessionId, prompt: [{ type: 'text', text: input.prompt }] }, input.timeoutMs, input.localDispatchId);
            if (!flight.result || flight.result.status === 'UNKNOWN') {
                flight.uncertain = true;
                return { localDispatchId: input.localDispatchId, externalTaskId: null, externalSessionId: input.sessionId, status: 'UNKNOWN', acknowledgedAt: null, rawResponseEvidenceIds: [], unavailableReason: 'Terminal ACP response failed validation; Core retains raw evidence, no success inferred' };
            }
            return { localDispatchId: input.localDispatchId, externalTaskId: null, externalSessionId: input.sessionId, status: 'ACKNOWLEDGED', acknowledgedAt: this.runtime.now(), rawResponseEvidenceIds: [], unavailableReason: 'ACP response acknowledges only at prompt settlement; no external task ID' };
        }
        catch (error) {
            if (error instanceof AdapterError && error.code === 'REJECTED' && flight.result?.status === 'FAILED')
                return { localDispatchId: input.localDispatchId, externalTaskId: null, externalSessionId: input.sessionId, status: 'REJECTED', acknowledgedAt: this.runtime.now(), rawResponseEvidenceIds: [], unavailableReason: 'ACP rejected prompt' };
            flight.uncertain = true;
            return { localDispatchId: input.localDispatchId, externalTaskId: null, externalSessionId: input.sessionId, status: 'UNKNOWN', acknowledgedAt: null, rawResponseEvidenceIds: [], unavailableReason: 'Prompt response lost/timeout; never automatically resubmit; Core assigns raw evidence IDs' };
        }
    }
    async getTaskStatus(id: string) { const f = this.tasks.get(id); return { status: f?.result ? 'SETTLED' as const : f && !f.uncertain ? 'IN_FLIGHT' as const : 'UNKNOWN' as const, source: 'LOCAL_OBSERVATION' as const, limitation: 'No native task query; deadline or transport loss means unknown' }; }
    async getTaskResult(id: string) { return this.tasks.get(id)?.result ?? AgentResultSchema.parse({ status: 'UNKNOWN', content: null, artifacts: [], summary: 'No correlated terminal response observed', usage: null, usageUnavailableReason: 'ACP context occupancy is not billable usage', completedAt: null, quiescent: false, rawEvidenceIds: [] }); }
    streamTaskEvents(listener: (e: AgentObservation, raw: unknown) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    private emit(f: Flight, eventType: AgentObservation['eventType'], sourceMethod: string, payload: unknown, ordering: AgentObservation['ordering']) {
        f.wireBytes += Buffer.byteLength(JSON.stringify(payload));
        if (f.sequence >= 2048 || f.wireBytes > 8 * 1048576)
            throw new AdapterError('PROTOCOL_ERROR', 'Task event budget exceeded');
        const e: AgentObservation = { dispatchId: f.input.localDispatchId, sessionId: f.input.internalSessionId, connectionEpoch: f.input.connectionEpoch, receiveSequence: ++f.sequence, eventType, sourceMethod, nativeEventId: null, nativeSequence: null, ordering, payload: z.json().parse(payload) };
        for (const listener of this.listeners)
            listener(e, payload);
    }
    private notification(method: string, raw: unknown) {
        if (method !== 'session/update')
            return;
        const parsed = z.object({ sessionId: z.string(), update: z.object({ sessionUpdate: z.string() }).passthrough() }).safeParse(raw);
        if (!parsed.success) {
            for (const f of this.tasks.values())
                if (!f.result)
                    this.emit(f, 'AGENT_TASK_INTERRUPTED', method, { invalidPayload: true, raw }, 'OUT_OF_ORDER');
            return;
        }
        const { sessionId, update } = parsed.data, flight = [...this.tasks.values()].reverse().find(f => f.input.sessionId === sessionId && !f.result);
        if (!flight)
            return;
        if (!flight.activityObserved) {
            flight.activityObserved = true;
            this.emit(flight, 'AGENT_TASK_STARTED', method, { observedSessionActivity: true, limitation: 'Session activity during pending prompt; not an independent execution-status query', wire: raw }, 'LOCAL_RECEIVE_ORDER');
        }
        let type: AgentObservation['eventType'] = 'AGENT_TASK_PROGRESS', ordering: AgentObservation['ordering'] = 'LOCAL_RECEIVE_ORDER';
        if (update.sessionUpdate === 'agent_message_chunk') {
            const content = z.object({ type: z.string(), text: z.string().optional(), uri: z.string().optional() }).safeParse(update.content);
            if (!content.success) {
                this.emit(flight, 'AGENT_TASK_INTERRUPTED', method, { invalidPayload: true }, 'OUT_OF_ORDER');
                return;
            }
            type = 'AGENT_MESSAGE_RECEIVED';
            if (content.data.type === 'text' && content.data.text) {
                if (flight.messages.join('').length + content.data.text.length > 1048576)
                    throw new AdapterError('PROTOCOL_ERROR', 'Task output exceeds bound');
                flight.messages.push(content.data.text);
            }
            if (content.data.type === 'resource_link' && content.data.uri) {
                type = 'AGENT_ARTIFACT_CREATED';
                if (flight.artifacts.length >= 256)
                    throw new AdapterError('PROTOCOL_ERROR', 'Artifact count exceeds bound');
                flight.artifacts.push({ uri: content.data.uri, claimedHash: null });
            }
        }
        else if (update.sessionUpdate === 'usage_update') {
            z.object({ used: z.number().nonnegative(), size: z.number().positive() }).parse(update);
            flight.contextOccupancyObserved = true;
            type = 'AGENT_USAGE_REPORTED';
        }
        else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            const tool = z.object({ toolCallId: z.string(), status: z.enum(['pending', 'in_progress', 'completed', 'failed']), title: z.string().optional(), rawInput: z.unknown().optional() }).safeParse(update);
            if (!tool.success)
                ordering = 'OUT_OF_ORDER';
            else {
                if (tool.data.title || tool.data.rawInput !== undefined)
                    flight.toolObservations.set(tool.data.toolCallId, { title: tool.data.title, rawInput: tool.data.rawInput, sequence: 0, sessionUpdate: update.sessionUpdate === 'tool_call' ? 'tool_call' : 'tool_call_update' });
                const prior = flight.tools.get(tool.data.toolCallId);
                if ((update.sessionUpdate === 'tool_call_update' && !prior) || (prior === 'completed' && tool.data.status === 'in_progress') || (prior === 'failed' && tool.data.status === 'in_progress'))
                    ordering = 'OUT_OF_ORDER';
                else
                    flight.tools.set(tool.data.toolCallId, tool.data.status);
                const observed = flight.toolObservations.get(tool.data.toolCallId);
                if (observed && observed.sequence === 0)
                    flight.toolObservations.set(tool.data.toolCallId, { ...observed, sequence: flight.sequence + 1 });
            }
        }
        else if (!['config_option_update', 'agent_thought_chunk', 'user_message_chunk'].includes(update.sessionUpdate))
            ordering = 'OUT_OF_ORDER';
        this.emit(flight, type, method, raw, ordering);
    }
    private response(f: Flight, raw: unknown, error: boolean) {
        if (f.result) {
            this.emit(f, 'AGENT_TASK_PROGRESS', 'session/prompt/duplicate-response', { duplicate: true, wire: raw }, 'LOCAL_RECEIVE_ORDER');
            return;
        }
        const parsed = z.object({ stopReason: z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']) }).safeParse(raw);
        const status = error ? 'FAILED' : !parsed.success ? 'UNKNOWN' : parsed.data.stopReason === 'cancelled' ? 'CANCELLED' : 'COMPLETION_CLAIM';
        if (!error && parsed.success)
            this.emit(f, 'AGENT_TASK_ACCEPTED', 'session/prompt/response', { acknowledgedAtSettlement: true, wire: raw }, 'LOCAL_RECEIVE_ORDER');
        const content = f.messages.join('');
        let artifacts = f.artifacts;
        // This is a declared AgentFlow output schema inside ordinary text, not a
        // fabricated DSH method or extension. Absent/invalid output stays unavailable.
        try {
            const declared = z.object({ agentflowArtifacts: z.array(z.object({ uri: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).max(256) }).parse(JSON.parse(content) as unknown);
            artifacts = declared.agentflowArtifacts.map(a => ({ uri: a.uri, claimedHash: a.sha256 }));
        }
        catch { }
        f.result = AgentResultSchema.parse({ status, content: content || null, artifacts, summary: error ? 'ACP prompt failed' : parsed.success ? `ACP stop reason: ${parsed.data.stopReason}; business completion not implied` : 'Invalid terminal response', usage: null, usageUnavailableReason: 'DSH ACP usage_update reports context occupancy, not billable usage', completedAt: this.runtime.now(), quiescent: false, rawEvidenceIds: [] });
        this.emit(f, status === 'FAILED' ? 'AGENT_TASK_FAILED' : status === 'CANCELLED' ? 'AGENT_TASK_CANCELLED' : status === 'UNKNOWN' ? 'AGENT_TASK_INTERRUPTED' : 'AGENT_TASK_COMPLETED', 'session/prompt/response', { wire: raw, result: f.result, usageObservability: this.usageObservability, contextOccupancyObserved: f.contextOccupancyObserved }, 'LOCAL_RECEIVE_ORDER');
    }
    async cancelTask(id: string, timeoutMs: number) {
        this.require('task_cancellation');
        const f = this.tasks.get(id);
        if (!f)
            return { status: 'CANCEL_UNKNOWN' as const, detail: 'No correlated prompt; native task query unavailable' };
        ensure(Number.isInteger(timeoutMs) && timeoutMs >= 10 && timeoutMs <= 60000, 'INVALID_TIMEOUT', 'Cancellation deadline must be 10..60000ms');
        this.peer.notify('session/cancel', { sessionId: f.input.sessionId });
        const end = performance.now() + timeoutMs;
        while (!f.result && performance.now() < end)
            await new Promise(r => setTimeout(r, 5));
        return f.result?.status === 'CANCELLED' ? { status: 'CANCEL_CONFIRMED' as const, detail: 'Observed cancelled response to original ACP prompt' } : f.result ? { status: 'CANCEL_FAILED' as const, detail: 'Prompt ended without cancelled confirmation' } : { status: 'CANCEL_UNKNOWN' as const, detail: 'Cancellation has no ACP ACK and no terminal confirmation before deadline' };
    }
    dispose() {
        for (const fn of this.unsubscribe)
            fn();
        this.peer.close();
    }
}
