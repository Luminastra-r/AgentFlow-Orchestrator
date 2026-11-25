# Reliable Handoff Delivery

Phase 03A-1B reuses immutable `handoff_contracts`, HandoffService, RoleInvocationService, OperationService and AgentOrchestrator. Delivery does not have a parallel lifecycle state machine or a separate Task. Its query joins original execution facts.

`request(handoffId,projectId,options,key)` revalidates the existing Handoff Contract and persists `handoff.requested`. The synchronous EventEngine consumer creates only `handoff.ready` in the original transaction. `pump()` runs outside that transaction and invokes the target role. No network I/O occurs inside a synchronous consumer. This is explicit delivery of approved work, not automatic selection of a next business Task.

One Handoff always derives one stable Invocation UUID and command key from its immutable ID. Changing a caller delivery key cannot create another Invocation. Different input for the same Invocation is rejected. Repeated deliveries retain separate delivery observations while the original Invocation claim fences external execution. Unresolved claims are not replay permission. Deferral is permitted only before external work and does not emit a dispatched fact.

The delivery budget account, deadline, target Role, Context Package, Task, PlanVersion and execution generation come from the existing contract. Caller options cannot replace those fields. The Invocation estimate cannot exceed the Handoff budget ceiling. HandoffService and RoleInvocationService still revalidate role, current Context, current plan/head and the original budget/security boundaries before a first send.

`query` separates durable dispatch count, Operation acknowledgement, correlated target acceptance, observed Agent start, completion claim, original Acceptance Gate results, and current generation. An ACP prompt response is not independent remote query proof. A completion claim is not Task acceptance. No target acceptance/start is invented when the adapter did not report it.

Reconciliation and cancellation delegate to the original Invocation/Operation/Agent services. Unsupported remote query leaves UNKNOWN or MANUAL_REVIEW. Local cancellation does not assert remote stop and never releases unknown usage. Cancelling a prepared Operation uses the original unsent proof and budget release path. Cancelling after send uses protocol observations, without claiming guaranteed remote cancellation.

Each ready delivery is isolated. A refused preflight records a durable REFUSED receipt and event, so it cannot starve later valid work. This receipt consumes the delivery observation, not an uncertain external Operation. After correcting a preflight condition, an explicit new request can recheck authorization. A previously claimed Invocation still cannot be automatically resent. Deferred ready work remains pending until its earliest start and is not marked dispatched.

The existing five contract edges remain supported for validation. Runtime dispatch additionally requires the target role to own a valid execution Attempt under the original backend rules. In particular an Agent Builder Attempt cannot be relabelled as a Reviewer Attempt. Separate role work requires existing approved Task/Attempt ownership, not a new state machine or bypass of the Gateway guard.

Eight tests in `handoff-delivery.test.ts` cover stable Invocation identity/immutable scope, inflated budget rejection, Context expiry, transaction-only enqueue, cross-project refusal, the actual EventEngine → Application service → ACP peer path, disconnect/UNKNOWN without another Session or Operation, and a refused ready item followed by a valid item. The actual dispatch test uses a Planner→Builder Contract; three separately requested ready deliveries produce one external Operation with dispatch count one and one Session. The independent peer records the Context Package ID/hash and DATA_ONLY structure. It does not establish that all five role edges have completed actual dispatch end to end.

Verification command: `node --test dist/tests/integration/role-invocation-recovery.test.js dist/tests/integration/handoff-delivery.test.js`. These new protocol/process cases are separate from the inherited tests; no original assertion was removed or skipped.


Phase03A-1B.1 extension: [cross-role contract](CROSS_ROLE_INVOCATION_AUTHORIZATION.md), [atomic recovery](HANDOFF_DISPATCH_RECOVERY.md) and [final closure report](PHASE_03A_1B_1_REPORT.md) describe the explicit ATOMIC_V1 path. The preceding03A-1B limitations remain historical/legacy behavior; they are not a claim that ATOMIC_V1 changes Attempt Owner or permits arbitrary Agent roles.
