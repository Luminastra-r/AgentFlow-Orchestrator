# Phase 3B-3 end-to-end scenarios

Two controlled Fake scenarios are exercised. Neither proves real DSH,
real model billing, real OS isolation or Night Dev.

## Scenario 1 — one start delivers the five-Task project through repair and integration

Test: `tests/integration/phase3b2b-integration.test.ts` (reused unchanged for
its full vertical flow; it now runs through the new bounded repair path).

DAG: `files → (files2, files3) → files4 (integration gate) → files5`.

1. Exactly one `start()` is called.
2. `files` completes and is integrated.
3. `files2`/`files3` become Ready and run in real Git Worktrees; their first
   Reviewer round requests changes, the durable repair budget allows one round,
   and each Task passes the original Task Gate after repair.
4. The accepted branches merge in approved order; the integration check runs a
   real process in the Integration Worktree; `delivery.integration_accepted`
   is recorded.
5. `files4` is released by the integration consumer, not by generic readiness.
6. `files5` follows the durable `files4` completion.
7. Fake Formal Integration, three Milestones and Project acceptance run on the
   final integrated Worktree; the Project reaches
   `READY_FOR_HUMAN_ACCEPTANCE`.

Observed in the Phase 3B-3 run:
- five Tasks `COMPLETED` with current Task Acceptance;
- integration gate `ACCEPTED`, then `STALE` once D/E advance the baseline;
- integration worktree contains all five accepted artifacts;
- D's `task.ready` follows `delivery.integration_accepted`;
- E's attempt follows D's completion;
- manual additional Task prompts after `start()`: 0;
- each successful repair leaves an `AUTONOMY_REPAIR` evidence and a PM
  `REQUEST_BOUNDED_REPAIR` decision before the repair prompt.

## Scenario 2 — repair exhaustion, Planner proposal, Safe Drain and cross-process recovery

This scenario is split into two focused runs because each has a different
failure mode and they share the same durable facts.

### 2a. v2 exhaustion, proposal, approval, Safe Drain, v3 continuation

Test: `tests/integration/phase3b3-replan.test.ts`.

v2: `files` (succeeds), `files2` (reviewer keeps requesting changes; the
per-Task repair budget is exhausted), `files3` (worker response is lost).

1. `files` is accepted and committed.
2. `files2` exhausts its approved repair budget and blocks.
3. `files3` has an UNKNOWN external Operation and keeps its Worktree/fence.
4. The Planner proposal creates only a DRAFT v3; the active version stays v2.
5. Activation without a trusted human approval is rejected.
6. A `PLAN_APPROVAL` Evidence from `HUMAN_CONFIRMATION` is recorded once.
7. Safe Drain releases the accepted, integrated `files` Worktree; it keeps
   `files2` blocked and `files3` UNKNOWN quarantined.
8. v3 is approved and activated by the existing commands; its own branch
   namespace starts from the current integrated baseline.
9. v3 re-allocates the released `files` path and completes `files` and
   `files4`; v3 `files3` stays blocked because the old UNKNOWN Worktree owns
   that path.
10. Old evidence remains attributed to v2; v3 accepts its own new acceptance.

### 2b. Cross-process recovery from SQLite

Test: `tests/integration/phase3b3-recovery.test.ts`.

Process 1 (separate Node process):
1. starts the project with `files`, `files2` (depends on `files`), `files3`;
2. `files` exhausts its per-Task repair budget and blocks;
3. `files3` loses its response and leaves an UNKNOWN AGENT_DISPATCH;
4. two durable Human Action Requests are materialized (repair exhaustion and
   UNKNOWN operation);
5. the process exits.

Process 2 (a different OS process over the same database):
1. re-composes the Host; nothing is replayed from process 1's memory;
2. rebuilds the Project Coordination View from SQLite;
3. a trusted operator resolves the `files` request with one additional
   authorized repair;
4. `files` becomes Ready, retries in its settled Worktree with Attempt
   generation 2, and passes the Task Gate;
5. `files2` then runs and is accepted;
6. `files3` remains DISPATCHING/UNKNOWN; its original AGENT_DISPATCH is still
   the only one with `dispatchCount = 1`;
7. its fence stays `QUARANTINED`, its Worktree stays on disk and its Human
   Action Request stays OPEN;
8. Evidence and ledger counts are not reset; the coordination view lists the
   pending human item, UNKNOWN operation and accepted outcomes.

Observed diagnostics:
- process 1: `files:BLOCKED`, `files2:PENDING`, `files3:DISPATCHING`,
  2 human actions, 7 operations;
- process 2: `files:COMPLETED`, `files2:COMPLETED`,
  `files3:DISPATCHING`, 2 human actions (one RESOLVED, one OPEN), 21 operations.

## Failure matrix (new behaviour only)

| Case | Test | Result |
| --- | --- | --- |
| Duplicate blocked/completion event | phase3b3-coordination A1, phase3b2a B-T1 | no new Attempt, repair, decision or request |
| Repair budget exhausted | A1/A2 | Task blocked, Builder not called again, human request durable |
| Independent sibling | A1/A2 | sibling completes/accepted; blocked Task stays blocked |
| Planner proposal activation | replan | rejected without `PLAN_APPROVAL` |
| Unauthorized v3 | replan | active version unchanged |
| Old-plan events into v3 | replan + phase3b2b C5 | no old acceptance imported |
| Released Worktree reallocation | replan | same path, new branch, new base |
| UNKNOWN Worktree | replan + recovery | retained, fence not RELEASED, no replay |
| Host restart | recovery | new PID, view rebuilt, safe work continues |
| Pending human item | recovery | same request id remains OPEN |
| Budget/usage | recovery | ledger/evidence counts monotonic, limits unchanged |
| Paused project | phase3b2a B-T6 | no new Task or operation |
