import { z } from 'zod';
import { Id, Key, Text, Utc, Hash, Revision } from '../models.js';
const meta = { id: Id, rowVersion: Revision, createdAt: Utc, updatedAt: Utc };
export const Support = z.enum(['SUPPORTED', 'UNSUPPORTED', 'UNKNOWN', 'PARTIAL']);
export const CapabilityName = z.enum(['session_creation', 'session_resume', 'session_close', 'task_submission', 'event_streaming', 'task_status_query', 'task_result_query', 'task_cancellation', 'model_selection', 'agent_preset_selection', 'usage_reporting', 'operation_reconciliation', 'artifact_export', 'execution_log_export', 'event_replay', 'idempotent_submission']);
export type CapabilityName = z.infer<typeof CapabilityName>;
export const CapabilitySchema = z.strictObject({ name: CapabilityName, support: Support, version: Text, evidenceSource: z.enum(['OFFICIAL_SOURCE', 'HANDSHAKE', 'LOCAL_OBSERVATION', 'LOCAL_POLICY']), evidence: Text, limitations: z.array(Text), runtimeVerified: z.boolean() });
export type AgentCapability = z.infer<typeof CapabilitySchema>;
export const ProfileConfigSchema = z.strictObject({ agentId: Key, agentName: Text, adapterType: Key, contractVersion: z.literal('1'), runtimeProfile: Key, defaultModel: Text.nullable(), agentPreset: Key.nullable(),
    requiredCapabilities: z.array(CapabilityName), permissionScope: z.strictObject({ projectIds: z.array(Id).min(1), workspaceAliases: z.array(Key).min(1), allowPathDisclosure: z.boolean(), readArtifacts: z.boolean() }),
    concurrencyLimit: z.number().int().min(1).max(32), timeoutPolicy: z.strictObject({ requestMs: z.number().int().min(10).max(3600000), cancelMs: z.number().int().min(10).max(60000) }), enabled: z.boolean() });
export const ProfileSchema = ProfileConfigSchema.extend(meta);
export type AgentProfile = z.infer<typeof ProfileSchema>;
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;
export const SessionSchema = z.strictObject({ ...meta, projectId: Id, profileId: Id, workspaceAlias: Key, externalSessionId: Text.nullable(), status: z.enum(['CREATING', 'OPEN', 'RESUMING', 'DISCONNECTED', 'CLOSING', 'CLOSED', 'UNKNOWN']), connectionEpoch: Revision, creationKey: Text, capabilities: z.array(CapabilitySchema), configuration: z.json().nullable().default(null), limitation: Text.nullable() });
export type AgentSession = z.infer<typeof SessionSchema>;
export const BindingSchema = z.strictObject({ projectId: Id, taskId: Id, attemptId: Id, operationId: Id, planVersionId: Id, executionGeneration: Revision, idempotencyKey: Text });
export type AgentBinding = z.infer<typeof BindingSchema>;
export const ArtifactReferenceSchema = z.strictObject({ uri: Text, claimedHash: Hash.nullable() });
export const AgentResultSchema = z.strictObject({ status: z.enum(['COMPLETION_CLAIM', 'FAILED', 'CANCELLED', 'UNKNOWN']), content: z.string().max(1048576).nullable(), contentTruncated: z.boolean().default(false), artifacts: z.array(ArtifactReferenceSchema).max(256), summary: Text, usage: z.null(), usageUnavailableReason: Text, completedAt: Utc.nullable(), quiescent: z.boolean(), rawEvidenceIds: z.array(Id) });
export type AgentTaskResult = z.infer<typeof AgentResultSchema>;
export const AgentSubmissionSchema = z.strictObject({ localDispatchId: Id, externalTaskId: Text.nullable(), externalSessionId: Text, status: z.enum(['ACKNOWLEDGED', 'UNKNOWN', 'REJECTED']), acknowledgedAt: Utc.nullable(), rawResponseEvidenceIds: z.array(Id), unavailableReason: Text.nullable() });
export type AgentTaskSubmission = z.infer<typeof AgentSubmissionSchema>;
export const DispatchSchema = z.strictObject({ ...meta, sessionId: Id, binding: BindingSchema, fingerprint: Hash, transportStatus: z.enum(['PREPARED', 'DISPATCHING', 'SETTLED', 'UNKNOWN']), externalTaskId: Text.nullable(), result: AgentResultSchema.nullable(), controlEpoch: Revision });
export type AgentDispatch = z.infer<typeof DispatchSchema>;
export const CancelStatus = z.enum(['CANCEL_REQUESTED', 'CANCEL_ACKNOWLEDGED', 'CANCEL_CONFIRMED', 'CANCEL_UNKNOWN', 'CANCEL_FAILED']);
export const CancellationSchema = z.strictObject({ ...meta, dispatchId: Id, operationId: Id, status: CancelStatus, evidenceIds: z.array(Id), detail: Text });
export type AgentCancellation = z.infer<typeof CancellationSchema>;
export const AgentEventType = z.enum(['AGENT_SESSION_CREATED', 'AGENT_TASK_ACCEPTED', 'AGENT_TASK_STARTED', 'AGENT_TASK_PROGRESS', 'AGENT_TASK_COMPLETED', 'AGENT_TASK_FAILED', 'AGENT_TASK_CANCELLED', 'AGENT_TASK_INTERRUPTED', 'AGENT_MESSAGE_RECEIVED', 'AGENT_ARTIFACT_CREATED', 'AGENT_USAGE_REPORTED', 'AGENT_DISCONNECTED', 'AGENT_RECONNECTED']);
export type AgentEventType = z.infer<typeof AgentEventType>;
export const ObservationSchema = z.strictObject({ dispatchId: Id, sessionId: Id, connectionEpoch: Revision, receiveSequence: Revision, eventType: AgentEventType, sourceMethod: Text, nativeEventId: Text.nullable(), nativeSequence: z.number().int().nonnegative().nullable(), ordering: z.enum(['LOCAL_RECEIVE_ORDER', 'OUT_OF_ORDER', 'STALE_CONNECTION']), payload: z.json() });
export type AgentObservation = z.infer<typeof ObservationSchema>;
export const AgentReceiptSchema = z.strictObject({ ...meta, observation: ObservationSchema, contentFingerprint: Hash, rawEvidenceId: Id, domainEventId: Id, processed: z.boolean(), error: Text.nullable() });
export const agentSchemas = { agent_profiles: ProfileSchema, agent_sessions: SessionSchema, agent_dispatches: DispatchSchema, agent_cancellations: CancellationSchema, agent_event_receipts: AgentReceiptSchema };
export type AgentEntities = {
    [K in keyof typeof agentSchemas]: z.infer<(typeof agentSchemas)[K]>;
};
export type AgentTable = keyof AgentEntities;
