# Role Invocation execution

Phase 03A-1B, 2026-11-06. Application service: `src/application/roles/invocation.ts`.

`RoleInvocationService.invoke(input,key)` binds a stable invocation UUID to the existing Role Contract, Context Package, Project/approved active PlanVersion/Task/Attempt/generation, budget account, deadline and optional validated Handoff. The durable identity key is `role-invocation/<UUID>` in the original command receipts. The caller key cannot create a second execution. There is no Invocation state machine or additional ledger.

Preflight validates Role permission, current Context hashes and scope, active Attempt ownership, current Host assembly, original Role Model Routing and budget availability. A Handoff is revalidated and bound to exactly one invocation in the same claim transaction. Escalation requests consume the configured role-version/project ceiling transactionally through original durable events, even if a new UUID or authorization note is supplied. A new Role Contract version is a trusted administrative decision, not an Agent bypass.

The actual authority comes from the immutable approved PlanVersion and its approval/hash. `source_authorization_reference` is an audit note; `get()` and `checkpoint()` derive the persisted approval and content hash independently.

MODEL_GATEWAY calls the original ModelGateway with a request UUID equal to the invocation UUID. It keeps original reservation, Operation dispatch, Permit consumption, final transport fence, Provider Usage Evidence and integer Budget Ledger settlement. Context/Role/Host are revalidated by the credential guard immediately before send. A reported result with missing Usage remains UNKNOWN and retains its reservation.

AGENT_ADAPTER uses the original Session Manager and AgentOrchestrator, with the negotiated test-only structured Context protocol. Standard DSH ACP does not advertise that extension and is rejected. Prepare the exact Session and start its existing Attempt before assembling Context or registering a Handoff, because these lifecycle changes modify the Task/Attempt sources. Dispatch verifies the exact existing session binding and runs a final Context guard at its transport boundary. The Fake ACP path is unpaid protocol simulation; unknown remote model Usage is never represented as zero billable usage or a real billing guarantee.

Once a claim exists, invoke is inspection-only on replay. A crash between the claim and Operation creation therefore stays claimed without confirmed external work; it never creates another session or equivalent request automatically. Reconcile/cancel/recover delegate to original Operation and Agent lifecycle services. Cancellation before dispatch is durable and checked again after awaited Session binding. An unconfirmed external cancellation remains uncertain.

Deferral stores an immutable reference-only receipt and event, creates no Operation or reservation, and is available through get/cancel/checkpoint. Starting when due revalidates all current state. Changing the deferred identity or cancelling it blocks execution. No price-window scheduler is implemented.

Queries validate Project/Plan/Task/Attempt/generation/Role on ModelJournal, Operation and Agent dispatch associations, plus Project/Profile/workspace on Session. Existing unrelated model request IDs cannot be adopted as new invocations. Denials store sanitized codes when an actual same-scope Attempt exists; malformed or foreign identities cannot fabricate another project's audit history.

Receipt/event observations include Context ID/hash, backend, serialization protocol, result and observation time. These are transport/result facts, not Task Acceptance. RoleExecutionEvidenceService performs a separate explicit evaluation through the original deterministic gate. The original Gateway and Invocation guard require the invoked Role to own the Attempt; full same-Task Builder-to-Reviewer execution is not implemented by relaxing that authorization boundary.


Final review boundary: the current negotiated Fake Agent execution path permits Builder only, rechecks SUBMIT_TASK_RESULT and MODIFY_SOURCE_CODE against the actual workspace, and refuses other Agent roles until their remote execution policy can be verified. Role text is not an OS tool sandbox. Host proof also checks the negotiated Context protocol; unresolved Session identity is UNKNOWN health.


Phase03A-1B.1 extension: [cross-role contract](CROSS_ROLE_INVOCATION_AUTHORIZATION.md), [atomic recovery](HANDOFF_DISPATCH_RECOVERY.md) and [final closure report](PHASE_03A_1B_1_REPORT.md) describe the explicit ATOMIC_V1 path. The preceding03A-1B limitations remain historical/legacy behavior; they are not a claim that ATOMIC_V1 changes Attempt Owner or permits arbitrary Agent roles.
