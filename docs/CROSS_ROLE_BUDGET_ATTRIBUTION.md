# Cross-role budget attribution

The existing BudgetService, Model Gateway, ModelJournal, original reservations and append-only Budget Ledger remain the sole accounting system. Task/project/attempt attribution remains tied to the actual execution anchor. Additional Operation executionRoleId identifies the role that incurred that external side effect; roleContractId and invocationId bind it to the immutable authorized invocation.

For old Operations, actual role defaults to the immutable Attempt owner. New ATOMIC_V1 operations derive their actual role from the durable Role Contract/Context/Invocation relationship. Caller-supplied role strings cannot override this relationship. Existing SQLite Operation identity triggers prevent changing the additional attribution fields. No Migration010 is needed to add optional typed JSON identity fields to the existing entity schema.

Budget account selection uses the actual Operation role for ROLE scope while keeping PROJECT, PLAN_VERSION, TASK, ATTEMPT and MODEL constraints. Ledger rows include roleId and preserve their original operationId/attemptId references. ModelJournal's role, Gateway routing and Permit checks must agree with Operation attribution; Provider origin/allowed_roles and Security Gate therefore use the actual execution role rather than Builder's owner role for a Reviewer call.

Reservation, UNKNOWN and settlement still use the original idempotent budget services. Repeated Handoff/Invocation delivery cannot add a second Operation or settle one reservation twice. Missing/unknown Provider usage retains actualCost=null and its reservation, including cancellation where remote stop is not confirmed. Fake ACP Builder execution has no paid model usage and is not converted into a consumed model budget entry or a zero-valued real model bill.

The tests verify real local Fake HTTP calls for PM, Planner and Reviewer on one Builder Attempt, immutable Builder ownership, role-labelled ledger and ModelJournal records, actual Permit consumption, unknown Reviewer-role holds and an untouched Builder ROLE account. Source-level attribution is not a claim of real vendor billing accuracy.
