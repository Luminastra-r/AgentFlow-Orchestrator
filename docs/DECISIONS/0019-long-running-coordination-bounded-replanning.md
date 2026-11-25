# 0019 — Event-Triggered Coordination, Bounded Repair and Bounded Replanning

Status: Accepted for Phase 3B-3, Controlled Fake Scope

## Context

Phase 3B-2B proved parallel Worktree execution and trusted integration, but left
three practical gaps:

- repair was a hard-coded single round with no durable per-Task/per-Run budget;
- there was no auditable PM decision record and no durable Human Action Request;
- a new PlanVersion could not safely reclaim Worktrees owned by the previous
  version, and project coordination state had not been proven to survive a new
  process.

Constraints remain: one Core, EventEngine/Inbox/Dispatcher, Attempt/Evidence/
Budget/Gate system; approved PlanVersion is the authority; no migration 011;
Fake Host only.

## Decision

1. **PM coordination is one EventEngine consumer, not a scheduler.** A
   `pm-coordination` consumer subscribes to `task.blocked`, `task.failed`,
   `operation.unknown` and `operation.manual_review`. It makes a deterministic
   decision inside the delivery transaction and stores it in the Consumer
   Inbox. The continuation driver's existing pump materializes the exactly-once
   Inbox result into queryable receipts and Human Action Requests. There is no
   timer, no model poll and no second orchestration loop.

2. **Repair budget is durable Evidence, not a second ledger.** Each bounded
   repair writes one `AUTONOMY_REPAIR` Evidence record before the repair prompt
   is sent. Limits come from `ContinuationConfig.repair`
   (`maxRepairsPerTask`, `maxAttemptsPerTask`, `maxRepairsPerRun`, optional
   per-Task overrides). A Human Action resolution may add explicitly
   authorized repairs; the PM cannot.

3. **Escalation is durable.** An exhausted or unsafe state records
   `WAIT_FOR_HUMAN` and a `HUMAN_ACTION_REQUEST` command receipt with facts,
   attempted actions, evidence references, required decision, options and
   budget impact. A trusted host/operator reply records a
   `HUMAN_ACTION_RESOLUTION`; only `AUTHORIZE_REPAIR` makes the Task legal to
   execute again, and it does not alter budget accounts, plan approvals or
   acceptance.

4. **A Planner proposal can only create a DRAFT PlanVersion.** A
   `REPLAN_PROPOSAL` records the base version, draft hash, preserved outcomes,
   re-executed Tasks, invalidated acceptances and required approvals. A separate
   `PLAN_APPROVAL` Evidence record from `HUMAN_CONFIRMATION` must bind the exact
   proposal and draft hash before the existing `approveVersion` /
   `activateVersion` commands are used.

5. **Safe Drain is explicit and conservative.** Activation first records a
   `PLAN_DRAIN_INTENT`; the driver refuses new starts for the outgoing version.
   Completed Tasks are released only when `cleanup` proves the Attempt is
   settled, no Operation is unresolved, no Writer Session is open, the fence is
   released, the result is committed and the commit is integrated. All other
   Tasks/Worktrees are quarantined, and their execution facts are kept. An old
   plan Task with unresolved external work is stopped as `BLOCKED`/`UNKNOWN`,
   never blindly retried or deleted.

6. **Worktree branch identity is bound to the PlanVersion.** Retries inside one
   version reuse the same branch and may resume a settled dirty Worktree only
   when the previous Attempt has no unresolved Operation, no open Writer
   Session and no held fence. A new PlanVersion gets a new branch prefix, so a
   released path can be re-allocated without rewriting integration history.

7. **Integration facts are per PlanVersion.** The integration coordinator
   clears merge/conflict/acceptance memory before restoring a new version, so an
   old Task key can never satisfy a new gate.

8. **Project Coordination View is a projection.** `ProjectCoordinator.view()`
   rebuilds plan, Tasks, accepted outcomes, pending Handoffs, UNKNOWN
   Operations, Worktree/fence state, budget and recent Incidents from SQLite.
   It is not a second project memory and is not derived from chat history.

## Consequences

- The same EventEngine, Core, Evidence and acceptance gates are used; the new
  code adds schemas, a consumer, deterministic budget accounting and a
  drain/proposal service.
- No migration was added: auditable records reuse `command_receipts`,
  `evidence_records` and the Consumer Inbox.
- UNKNOWN Operations and fences remain fail-closed; `READY_FOR_HUMAN_ACCEPTANCE`
  is still the terminal Fake state.
- Real DSH, real model pricing, Night Dev, authenticated human identity and
  semantic merge repair remain out of scope.
