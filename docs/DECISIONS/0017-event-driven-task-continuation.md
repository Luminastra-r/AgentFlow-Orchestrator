# ADR 0017 — Event-driven autonomous Task continuation

Status: accepted for the controlled Fake Host scope (Phase 3B-2A). Not a production scheduler.

## Context

Phase 3B-1 delivered trustworthy single-Task execution and layered acceptance. Approved plans already had a DAG and a `task.completed` consumer that marks successors `READY`, but nothing started the released work; tests had to drive each Task manually.

## Decision

Add one opt-in host component, `TaskContinuationDriver` plus `TaskContinuationWorker`, that reads durable Ready state and drives the existing services. It is not a queue, event engine, budget ledger or task state machine.

- **Ready** is derived from the active approved PlanVersion, the ACTIVE Run, `Core.executable`, the approved dependency edges, a clear execution head, no unsettled external operation, resolved Builder profile/workspace, non-blocked role Budget and `HOST_PAUSE`.
- **Triggering** is the existing SQLite commit notification. The worker also scans on a bounded interval for restart/retry recovery; no LLM is asked what to do next.
- **Execution** uses `HandoffDeliveryService` → `handoff.ready` → `RoleInvocationService` (ATOMIC_V1) → `AgentOrchestrator.sendPrepared` → Fake ACP → Collector → deterministic check → `CrossRoleResultSets` → Reviewer → `ExecutionGate`.
- **Identity** is deterministic per Task generation and handoff round, so replay re-attaches to the same Attempt, Handoff, Invocation, ResultSet and Gate command instead of duplicating external work.
- **Release** is only the original Gate `ACCEPTED` path, which emits `task.completed`; the existing consumer releases successors.
- **Failure** is bounded: one Reviewer → PM → Builder repair; a second rejection or an unexpected step error marks the Attempt failed and the Task `BLOCKED`. UNKNOWN external operations are never resent.
- **Pause** reuses `Core.pauseForRuntimeSecurity`; a paused Task is not a Ready candidate.
- **Concurrency** is one Task at a time in this phase. Sequential same-workspace execution inherits the Writer/Acceptance fence from ADR 0016.

## Rejected alternatives

- A new Task queue, scheduler table or second event engine: duplicates existing durability and creates two authorities.
- Polling an LLM for the next Task: non-deterministic and outside the approved DAG.
- In-memory-only progress: cannot recover after a restart.
- Unbounded repair or automatic re-dispatch after UNKNOWN: can duplicate external side effects.

## Limits

Fake scope only. No parallel workers, no Worktree allocation, no real DSH/LLM, no Night Dev, no authenticated human approval, no production process isolation. Ready work is limited to the single active PlanVersion of one Plan.
