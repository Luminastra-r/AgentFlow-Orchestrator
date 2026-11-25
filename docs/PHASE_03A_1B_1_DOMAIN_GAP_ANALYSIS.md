# Phase 03A-1B.1 domain gap analysis

Stage A, 2026-11-06. Baseline build/typecheck and 938/938 tests pass. This decision is recorded before implementation changes. Existing 001–009 migration bytes and all 938 test source files have been snapshotted.

| Audit question | Current fact / minimal extension |
| --- | --- |
| Attempt owner | Immutable assignedRole, one current execution head per Task. Never relabel it. |
| Operation role | Currently inherited from Attempt; add immutable optional invocation/role references, derived from the trusted invocation claim rather than caller role text. Legacy operations retain their owner attribution. |
| Handoff target | Existing validated contract plus deterministic target invocation and receipt binding. Extend delivery associations with source invocation references; retain the original Task/Attempt scope. |
| Reviewer authority | Existing read-only RolePermission can inspect the current Builder Attempt; Gateway's owner equality prevents actual review. Require a validated invocation-specific role authorization for model operations, never Builder write permission. |
| Context | Existing assembler already produces target-role packages with current scope and trusted evidence. Reassemble each role and after mutable execution transitions. |
| Budget | Currently ROLE scope uses Attempt.assignedRole. Resolve actual immutable Operation role when invocation-bound; retain Project/Plan/Task/Attempt scopes and the same ledger. |
| Permit | Current Permit binds Operation/request/profile/generation but policy uses Attempt owner. Validate invocation-bound actual role and use it for security/destination checks. |
| Claim / Operation | Currently separate transactions. Split existing backend preparation from transport, then atomically commit claim + PREPARED Operation + reference-only dispatch intent using the existing ExecutionStore transaction. |
| Events | Existing synchronous Inbox consumer produces handoff.ready; network remains outside its transaction. An embedding worker can consume ready/recovery work, without selecting business tasks. |
| Proven unsent | A committed operation with PREPARED, dispatchCount=0, no consumed Permit and matching immutable intent can continue. DISPATCHING/ACK/unknown cannot be inferred unsent from local process death. |

## Choice

Choose B: retain the Builder Attempt as business execution owner and add invocation-bound Operation role attribution. A would require extra Attempts that compete for the single Task execution head and would falsely imply Builder termination just to obtain a review. B separates read-only review/coordinator/model calls from Builder execution while preserving the original Task/Attempt/Operation state machines.

Use original command_receipts for immutable invocation identity, source/target associations and dispatch intent; use optional immutable Operation identity fields for role references. The existing operation_identity trigger already protects arbitrary additional identity fields. No separate Invocation lifecycle table, Outbox, ledger or registry is justified at this audit point. If later implementation proves SQL referential protection cannot be expressed safely with existing storage, document that evidence before introducing Migration010.

Every model operation must validate the actual role contract and current role-scoped package, including on transport/recovery. Invoking a read-only role never changes Builder owner or grants source modification. ACP remains Builder-only with the explicitly negotiated Fake protocol. Model routes and account applicability use the actual operation role. Unknown usage remains a held reservation.

Repair remains one explicitly authorized Handoff inside the approved Task. Historical Artifact/Test/Review facts stay auditable; deterministic gate integration must distinguish the current verified artifact snapshot and its latest review from superseded snapshots. A model verdict alone never proves tests or creates acceptance. The existing Gate remains the sole completion authority.

Independent process tests will distinguish transaction rollback, PREPARED safe continuation, possible-send UNKNOWN and evidence-before-Gate idempotent evaluation. This is local Fake cross-role closure, not remote exactly-once, autonomous Task DAG scheduling or project delivery acceptance.
