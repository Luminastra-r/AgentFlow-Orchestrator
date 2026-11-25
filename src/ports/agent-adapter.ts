import type { AgentCapability, AgentBinding, AgentTaskResult, AgentTaskSubmission, AgentObservation, AgentProfile } from '../domain/agents/models.js';
export class AdapterError extends Error {
    constructor(readonly code: 'UNSUPPORTED' | 'UNKNOWN' | 'REJECTED' | 'PROTOCOL_ERROR', message: string) { super(message); this.name = 'AdapterError'; }
}
export interface AdapterSession {
    externalSessionId: string;
    configuration: unknown;
}
export interface AgentSessionScope {
    readonly projectId: string;
    readonly planVersionId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly executionGeneration: number;
}
export interface AgentAdapter {
    probeHealth?(signal:AbortSignal):Promise<'HEALTHY'|'UNAVAILABLE'|'UNKNOWN'>;
    probeSession?(sessionId:string,signal:AbortSignal):Promise<{status:'OPEN'|'CLOSED'|'UNKNOWN';source:'REMOTE_QUERY'|'LOCAL_OBSERVATION'}>;
    readonly id: string;
    readonly contractVersion: '1';
    initialize(): Promise<readonly AgentCapability[]>;
    describeCapabilities(): readonly AgentCapability[];
    createSession(input: {
        cwd: string;
        profile: AgentProfile;
        /** Trusted execution scope for adapters that isolate one worker process per Session. */
        scope?: AgentSessionScope;
    }): Promise<AdapterSession>;
    getSession(externalSessionId: string): Promise<{
        status: 'OPEN' | 'CLOSED' | 'UNKNOWN';
        source: 'LOCAL_OBSERVATION';
        limitation: string;
    }>;
    resumeSession(input: {
        externalSessionId: string;
        cwd: string;
        profile: AgentProfile;
    }): Promise<AdapterSession>;
    closeSession(externalSessionId: string): Promise<{
        confirmed: boolean;
        detail: string;
    }>;
    getSessionStatus(externalSessionId: string): Promise<{
        status: 'OPEN' | 'CLOSED' | 'UNKNOWN';
        source: 'LOCAL_OBSERVATION';
        limitation: string;
    }>;
    submitTask(input: {
        localDispatchId: string;
        internalSessionId: string;
        sessionId: string;
        connectionEpoch: number;
        binding: AgentBinding;
        prompt: string;
        timeoutMs: number;
    }): Promise<AgentTaskSubmission>;
    getTaskStatus(localDispatchId: string): Promise<{
        status: 'IN_FLIGHT' | 'SETTLED' | 'UNKNOWN';
        source: 'LOCAL_OBSERVATION';
        limitation: string;
    }>;
    getTaskResult(localDispatchId: string): Promise<AgentTaskResult>;
    streamTaskEvents(listener: (observation: AgentObservation, raw: unknown) => void): () => void;
    cancelTask(localDispatchId: string, timeoutMs: number): Promise<{
        status: 'CANCEL_CONFIRMED' | 'CANCEL_UNKNOWN' | 'CANCEL_FAILED';
        detail: string;
    }>;
    dispose(): void;
}
export interface JsonRpcPeer {
    request(method: string, params: unknown, timeoutMs: number, requestId?: string): Promise<unknown>;
    notify(method: string, params: unknown): void;
    onNotification(listener: (method: string, params: unknown) => void): () => void;
    onDisconnect(listener: (info?: {code:number|null;signal:string|null;reason:'EXIT'|'ERROR'|'STREAM'|'CLOSED'}) => void): () => void;
    onResponse(listener: (id: string, result: unknown, error: boolean) => void): () => void;
    /** Handles agent-initiated JSON-RPC requests (for example session/request_permission). */
    onClientRequest?(listener: (method: string, params: unknown) => Promise<unknown> | unknown): () => void;
    close(): void;
}
export interface WorkspaceAccess {
    authorize(projectId: string, workspaceAlias: string): string;
    readArtifact(projectId: string, workspaceAlias: string, uri: string, claimedHash: string | null): {
        content: unknown;
        contentHash: string;
        name: string;
    };
    /** Trusted read of a pre-approved source output; the hash is computed here, not claimed by the Agent. */
    readExpectedArtifact?(projectId: string, workspaceAlias: string, relativePath: string): {
        content: string;
        contentHash: string;
        name: string;
    };
}
export interface IsolationAuthority {
    isolate(input: {
        projectId: string;
        attemptId: string;
        workspaceAlias: string;
    }): Promise<{
        confirmed: boolean;
        method: string;
        detail: string;
    }>;
}
