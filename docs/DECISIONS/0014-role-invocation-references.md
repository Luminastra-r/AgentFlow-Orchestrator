# ADR0014 — Reference-based role invocation and bounded Fake protocol

Accepted for the implemented Phase03A-1B subset, 2026-11-06.

Invocation is an immutable association in command_receipts plus existing Operation/Session/ModelJournal identities. Handoff-to-invocation binding is claimed atomically. Execution status is derived from Operation, cancellation/session facts and Gate results; no duplicate state machine or Migration010 is necessary.

Context is checked again at transport. Because mutable Task/Attempt sources change when execution starts, Session and Attempt preparation precedes the executable Package. The AgentOrchestrator supports an optional final send guard; it is not a Gateway Permit and confers no remote ACP execution guarantee.

Standard DSH ACP's single user prompt cannot prove the required role hierarchy. A clearly named Fake protocol is negotiated and tested using real ACP client code. Standard peers are rejected, and real unattended Host execution remains blocked. No upstream capability is upgraded by the fake extension.

Preserve the Gateway's Attempt.assignedRole attribution rule. The full Builder→Reviewer same-task chain requires a separately reviewed minimal role-operation authorization relation, or an explicit approved review task contract with cross-task evidence references. This implementation does not silently change accounting/Permit/security attribution to claim that chain is complete. Overall phase acceptance must remain PARTIAL until the required vertical chain is demonstrated.
