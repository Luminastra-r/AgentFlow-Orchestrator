# Phase 3B-3 execution

## Scope

Long-running project coordination and bounded replanning, Controlled Fake
Scope. No real DSH, no real LLM billing, no Night Dev, no second orchestrator.

Baseline: Phase 3B-2B PASS, 1049/1049 tests.

## Component map

| Concern | Existing mechanism reused | New surface |
| --- | --- | --- |
| Event delivery | EventEngine, Inbox, Dispatcher, Recovery | `pm-coordination` consumer |
| Task execution | `TaskContinuationDriver` pump and Worktree service | durable repair budget, repair loop, attempt limit |
| Repair accounting | Evidence store and `command_receipts` | `AUTONOMY_REPAIR` Evidence, `REPAIR_POLICY` config |
| Escalation | Incident, Handoff, receipts, `HUMAN_CONFIRMATION` Evidence | `HUMAN_ACTION_REQUEST` / `HUMAN_ACTION_RESOLUTION` receipts |
| Planning | PlanVersion, `approveVersion`, `activateVersion` | `ReplanProposalService`, `PLAN_APPROVAL` Evidence |
| Plan switch | Core activation, Worktree cleanup, WorkspaceFence | `PLAN_DRAIN_INTENT` / `PLAN_DRAIN_RESULT`, Safe Drain |
| Integration | `GitIntegrationCoordinator` | per-PlanVersion restore, stale-fact isolation |
| Recovery | SQLite project/plan/task/attempt/operation tables | `ProjectCoordinationView`, cross-process host child |

No migration was added. Migration 001–010 were not modified.

## Batch A — PM coordination and bounded repair

Files:
- `src/application/autonomy/coordination.ts`
- `src/application/autonomy/continuation.ts`
- `src/application/events/consumer.ts` (consumer context exposes the delivery
  UnitOfWork)
- `src/application/events/engine.ts` (passes it through)
- `src/application/runtime-host.ts`

### Decision record

`CoordinationDecisionSchema` contains project, PlanVersion, trigger event,
affected Tasks, observed facts, decision type, reason, authorization
reference, evidence references, proposed next action and a deterministic
idempotency key. The decision types are the requested set:
`CONTINUE_INDEPENDENT_TASKS`, `REQUEST_BOUNDED_REPAIR`,
`REQUEST_PLANNER_DIAGNOSIS`, `PROPOSE_REPLAN`, `WAIT_FOR_HUMAN`,
`PAUSE_AFFECTED_SCOPE`, `RESUME_APPROVED_WORK`, `NO_ACTION`.

### Consumer semantics

- It runs only for `task.blocked`, `task.failed`, `operation.unknown` and
  `operation.manual_review`, and only for the project's current plan.
- It performs no external action and no model call. It computes facts from
  SQLite and returns the decision detail in the Inbox.
- The driver materializes the Inbox detail into a receipt decision and, when
  required, a Human Action Request. Duplicate deliveries reuse the same keys.
- Follow-up decisions record `CONTINUE_INDEPENDENT_TASKS` when another Ready
  Task exists, otherwise `REQUEST_PLANNER_DIAGNOSIS`.

### Bounded repair

- `RepairPolicy`: per Task (base plus optional per-Task override), per Run,
  per Task Attempt, plus explicit human-authorized additions.
- `RepairLedger.record` writes one Evidence record before any repair Builder
  prompt. Crash replay reuses the same Evidence key, so no double spend.
- The driver loop repeats Reviewer → original Task Gate until accepted or the
  budget refuses another round. A refusal blocks only the affected Task.
- UNKNOWN Operations never consume a normal repair; they are escalated and
  retried only through the existing reconciliation path.
- `ensureAttempt` refuses a new Attempt beyond `maxAttemptsPerTask`.

## Batch B — Replan proposal, Safe Drain and Worktree reallocation

Files:
- `src/application/autonomy/replanning.ts`
- `src/application/workspace/worktrees.ts`
- `src/application/workspace/isolation.ts`
- `src/application/delivery/git-integration.ts`

### Proposal

`ReplanProposalService.propose` validates the new snapshot, creates a DRAFT
version, records preserved accepted outcomes with their acceptance ids and
digests, lists re-executed Task keys and invalidated acceptances, and records
the Planner output as `REPLAN_PROPOSAL_SOURCE` Evidence. It cannot approve or
activate.

`approvalEvidence` records a `PLAN_APPROVAL` from `HUMAN_CONFIRMATION` binding
the proposal id, draft id and content hash. `activate` re-checks the binding,
the active base plan and the draft freshness, records drain intent, settles the
old plan, drains it, then calls the existing approval/activation commands.

### Safe Drain

Classification:

- accepted Task with a committed, integrated result and provably closed Writers
  → `cleanup` may remove the Worktree and the path/alias may be reallocated;
- accepted Task without integration or with a held fence → quarantined, path
  retained;
- blocked/failed Task → quarantined with its attempt facts;
- running Task with unresolved Operations → Attempt becomes `UNKNOWN`, Task
  becomes `BLOCKED` (quiescent), Worktree and fence retained;
- UNKNOWN/quarantined Worktree → never deleted, alias remains blocked.

The drain report is `PLAN_DRAIN_RESULT` Evidence.

### Reallocation

Task branches are bound to the PlanVersion (`.../<task>/v<planVersion>`). A
released Worktree path can therefore be provisioned again on a new branch from
the current integration baseline without touching old commits. A retry inside
one version may resume a settled dirty Worktree only when the previous Attempt
is `FAILED`/`INTERRUPTED`/`CANCELLED`, all its Operations are settled and no
pending, the fence is `RELEASED` and no Writer Session is open. The resulting
preflight explicitly allows the retained uncommitted files; `commitResult`
still rejects any undeclared path.

## Batch C — Durable coordination and cross-process recovery

Files:
- `src/application/autonomy/coordination.ts` (`view`)
- `tests/fixtures/phase3b3-setup.ts`
- `tests/fixtures/phase3b3-host-process.ts`
- `tests/integration/phase3b3-recovery.test.ts`

`ProjectCoordinator.view()` is rebuilt only from SQLite: active contract/version,
milestones, Ready/Running/Blocked/Completed Tasks, open Human Actions, pending
Handoffs, UNKNOWN Operations, Worktree + fence + writer state, accepted outcomes,
pending integration gates, budget balances, recent Incidents and the next legal
action.

The recovery test creates the project in the test process, then runs the real
Host in two separate Node processes over the same database. Process 1 blocks a
Task (zero approved repairs for that Task), loses an external response, and
exits. Process 2 re-composes the Host, resolves one Human Action as a trusted
operator, resumes the Task with a new Attempt, completes it and its dependent
Task, and leaves the UNKNOWN Worktree and escalation untouched. The test
asserts distinct PIDs, persistent Evidence/ledger counts, no second dispatch
for the UNKNOWN attempt, and a rebuilt coordination view.

## Verification

- Batch A directed tests: `tests/integration/phase3b3-coordination.test.ts`.
- Batch B directed test: `tests/integration/phase3b3-replan.test.ts`.
- Batch C directed test: `tests/integration/phase3b3-recovery.test.ts`.
- Existing 3B-2A/3B-2B directed suites were re-run unchanged.
- Final build, typecheck and full regression are recorded in the report.
