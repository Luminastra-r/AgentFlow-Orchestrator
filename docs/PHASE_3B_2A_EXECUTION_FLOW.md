# Phase 3B-2A execution flow

Scope: controlled Fake Host. This document describes the implemented autonomous continuation path. It is not a production scheduler and does not represent real DSH or real model execution.

## Reused control plane

No second Task queue, Event Engine, Budget Ledger, Task state machine or Agent registry was added.

| Concern | Existing component reused |
|---|---|
| Ready computation | `Core.executable(planId)`, `Core.refreshFromEvent`, `dependenciesSatisfied` |
| Durable release | `task.completed` event → `task-dependency-readiness` consumer |
| Wake-up | SQLite unit-of-work `notificationsFor(db).notify()` on committed events |
| Work dispatch | `HandoffDeliveryService`, `RoleInvocationService` (ATOMIC_V1), `HandoffWorker` queue |
| Worker execution | `AgentOrchestrator.dispatch` / `sendPrepared`, DeepSeek Fake ACP Adapter |
| Evidence and Gate | `AgentOrchestrator.pump`, `CrossRoleResultSets`, `ExecutionGate` |
| Workspace exclusivity | shared `workspace_fences` row (ADR 0016) |
| Budget | existing project/role accounts, reservations and settlement |
| Failure/incident | existing Gate `IncidentContext`, Task BLOCKED transition |
| Pause | existing `Core.pauseForRuntimeSecurity` control state |

## Task Ready rules

A Task can start only when all of the following hold, derived from records rather than text:

1. The current PlanVersion is `APPROVED`, its approval hash equals its content hash, and it is the active version.
2. The Plan's Run is `ACTIVE`.
3. The Task belongs to the active version and its status is `READY` (`Core.executable`).
4. Every predecessor edge in the approved snapshot is `task_completed` and the predecessor is `COMPLETED` (`dependenciesSatisfied`).
5. No current execution head is still in `CREATED/PREPARING/DISPATCHING/RUNNING/REVIEW`.
6. No external operation for the current attempt is `DISPATCHING/ACKNOWLEDGED/RUNNING/UNKNOWN/RECONCILING/MANUAL_REVIEW`.
7. The Builder role contract, Agent profile and authorized workspace alias resolve.
8. The configured role Budget accounts are present and not `blocked`.
9. Runtime security does not deny `HOST_PAUSE`.
10. The Task is not `PAUSED`, `BLOCKED`, `FAILED`, `CANCELLED` or `COMPLETED`.

Selection is deterministic: the first eligible Task in approved snapshot order. Only one Task executes per driver slot; a second pump re-entrancy returns zero. This is the phase's single-worker policy and the reason two Ready Tasks on the same workspace execute sequentially.

## Event chain

```
Gate ACCEPTED
  → Task transition COMPLETED + task.completed event (same DB transaction)
  → EventEngine discovers the delivery for task-dependency-readiness
  → Core.refreshFromEvent marks PENDING successors READY (same command receipt per event)
  → wake signal fires on commit
  → TaskContinuationWorker schedules TaskContinuationDriver.pump()
  → next Ready Task: Attempt → Session → Context → PM → Planner → Builder → Collector
  → Reviewer → ResultSet → Gate
```

Within a Task the driver uses the existing Handoff delivery path (`handoff.requested` → consumer → `handoff.ready` → `HandoffWorker.pump` → Role Invocation). The driver never calls an Agent adapter directly.

## Identities and idempotency

- Attempt command key: `auto/attempt/<taskId>/<generation>`. Re-execution returns the durable receipt.
- Handoff identity: `hash(task, executionGeneration, edge, round)` rendered as a UUID. A replay re-attaches to the same handoff and invocation.
- Context package key includes attempt, role, round and evidence ids; the latest publication supersedes older point-in-time observations.
- Result set, review and Gate keys are per attempt and round; an existing record is reused, never duplicated.
- The builder session uses `role-invocation/<invocationId>/session`; the Agent Adapter permits exactly one prompt per session, so a repaired round creates a new session.
- Duplicate `task.completed` events resolve to the same command receipt (same delivery key) and `refreshFromEvent` ignores tasks that are no longer `PENDING`.

## Bounded failure and recovery

- Gate rejection after Reviewer `REQUEST_CHANGES` triggers exactly one Reviewer → PM → Builder repair, then a second review. A further rejection marks the Attempt `FAILED` and the Task `BLOCKED` with the Gate reasons. There is no unbounded retry loop.
- An unexpected step error stops the Task immediately (`Continuation step failed: <code>`); it is never silently retried.
- A lost/UNKNOWN external dispatch is never resent. The Task remains in its durable status, the Writer Fence stays held, and the driver reports `UNKNOWN_OPERATION_REQUIRES_RECONCILIATION`.
- On a fresh composition, only `READY` Tasks without an attempt are started; completed steps are skipped by durable receipts, and prepared-but-unsent operations are resumed through the existing `RoleInvocationService.resumePending`.
- A new active PlanVersion cannot be released by an older `task.completed` event: `refreshFromEvent` compares the event's PlanVersion with the active pointer and returns no transitions.
- `Core.pauseForRuntimeSecurity` moves Tasks to `PAUSED`; no new Attempt, Session or Operation is created while they remain there.
- The Writer Fence is acquired before every Fake ACP prompt and released only by the confirmed close plus settled operation (ADR 0016).

## Deliberate limits

- One Task at a time; no parallel or multi-worktree execution (Phase 3B-2B).
- Deterministic checks are limited to `artifact-test` (JSON shape plus compile-only syntax validation of `.js/.cjs`). Unknown required checks block the Task instead of being ignored.
- Reviewer/PM/Planner behavior comes from the test Fake model host; no real LLM.
- Project acceptance remains `READY_FOR_HUMAN_ACCEPTANCE`; no authenticated human identity.
