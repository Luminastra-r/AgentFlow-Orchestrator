# Phase 03A-1B domain reuse audit

2026-11-06. Audit preceded implementation; the following records remain authoritative.

| Requirement | Existing owner | Reuse / extension |
| --- | --- | --- |
| Invocation identity | TaskAttempt, ExternalOperation, command_receipts | Immutable command claim and references; operation status remains authoritative |
| Handoff delivery | handoff_contracts, HandoffService | Delivery application service, deterministic invocation identity and unique receipt binding |
| ACK / UNKNOWN | OperationService | Dispatch fence, lease, recovery and reconciliation reused |
| Session identity | AgentOrchestrator, agent_sessions/dispatches | Existing creationKey/session/operation mapping; no new Session store |
| Context validity | ContextAssembler, ContextSourceService | Revalidate at admission and transport boundary |
| Goal ownership | Project / approved PlanVersion / Task | Original approval/hash and requirement IDs; caller authorization text is an audit annotation |
| Costs | ModelGateway / BudgetService / ModelJournal | Original reservation, Permit, Usage and ledger; no parallel accounting |
| Evidence | EvidenceService / ExecutionGate | Attribution receipts reference existing verified bytes and original provenance |
| Events | EventEngine / outbox / Inbox / Timer | Synchronous consumer queues ready work; asynchronous pump performs I/O outside transaction |

No Migration010: original append-only command_receipts can express an invocation claim, Handoff-to-invocation binding, deferral and cancellation intent. Existing external_operations owns all execution transitions. Existing ModelJournal request_id and agent_sessions.creationKey recover the association without mutable duplicate lifecycle fields. Events record new facts using the existing execution/external envelopes.

An interrupted claim without a discoverable Operation is conservatively retained for inspection; it is not silently replayed. This sacrifices automatic liveness at the claim-to-operation crash window. The full requirement to resume every proven-unsent invocation is not satisfied.

The existing Gateway and budget derive execution role from Attempt.assignedRole. An immutable Handoff has one Task/Attempt scope. Consequently same-task Builder→Reviewer paid execution is not representable by the current invocation path without an explicit reviewed authorization/attribution extension. This phase preserves the existing boundary and reports that vertical-chain gap instead of treating a Planner recommendation or a new role string as authority.
