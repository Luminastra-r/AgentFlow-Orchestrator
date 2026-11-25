# Phase 03A-1B interface contract

2026-11-06. Baseline build/typecheck and 903 tests passed outside the restricted sandbox. No Git initialization, dependency installation or database migration is introduced.

RoleInvocationService is the application entry point. Its strict exported input contains invocation UUID, role contract, exact RoleScope, context package, budget account/estimate, deadline, authorization annotation, optional Handoff/profile/escalation reason and optional deferral fields. The immutable claim uses role-invocation/<UUID>, independent of caller command keys. A Handoff may bind to only one invocation. Its execution state is derived from the original Operation. get/reconcile/cancel/recover/checkpoint preserve original ownership.

MODEL_GATEWAY uses the original ModelGateway, real HttpModelProvider transport, Permit and ledger. AGENT_ADAPTER uses the existing AgentOrchestrator and actual ACP client. Standard ACP does not provide the required instruction hierarchy. Only an explicitly negotiated test-peer structured protocol can carry the role envelope in this phase. Fake protocol support is not a DSH capability claim.

Context must describe the prepared Session/Attempt state. Prepare the Session with creationKey role-invocation/<UUID>/session and start its Attempt before publishing the corresponding mutable Context sources and assembling the Package. Dispatch accepts an already prepared exact Session binding and performs a synchronous Context/authorization check immediately before adapter submission. Generic legacy dispatch retains its existing CREATED→start behavior.

HandoffDeliveryService validates the original Handoff, generates a deterministic invocation UUID, persists handoff.requested, consumes it through the original Inbox into handoff.ready, and dispatches through a transaction-external pump. The pump must be driven by the embedding host; registering the consumer alone does not start an autonomous coordinator. Query separates send, transport ACK, observed target acceptance/start, completion claim and deterministic gate result.

RoleExecutionEvidenceService.collect accepts only invocation/project identifiers, summary and existing evidence IDs. Trusted lookup supplies actual ownership. evaluate explicitly calls the original Gate after collection. AgentOrchestrator.pump(false) collects existing authorized file evidence without automatically accepting before a caller's review boundary; the default preserves old behavior.

composeRuntimeHost remains the only composition root. Optional agentRuntime supplies actual Adapter/peer/workspaces/isolation ports and a pre-registered AgentRegistry. Host verification checks object/database relationships and recovery/consumer/probe registration. Controlled real Agent execution remains refused. No new Task/Plan/Handoff/Budget state machine is added.


Final review boundary: the current negotiated Fake Agent execution path permits Builder only, rechecks SUBMIT_TASK_RESULT and MODIFY_SOURCE_CODE against the actual workspace, and refuses other Agent roles until their remote execution policy can be verified. Role text is not an OS tool sandbox. Host proof also checks the negotiated Context protocol; unresolved Session identity is UNKNOWN health.


Phase03A-1B.1 extension: [cross-role contract](CROSS_ROLE_INVOCATION_AUTHORIZATION.md), [atomic recovery](HANDOFF_DISPATCH_RECOVERY.md) and [final closure report](PHASE_03A_1B_1_REPORT.md) describe the explicit ATOMIC_V1 path. The preceding03A-1B limitations remain historical/legacy behavior; they are not a claim that ATOMIC_V1 changes Attempt Owner or permits arbitrary Agent roles.
