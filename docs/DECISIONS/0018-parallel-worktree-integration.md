# 0018 — Parallel Worktrees and Approved Integration Gates

Status: Accepted for Phase 3B-2B, Controlled Fake Scope

## Context

Phase 3B-2A proved event-driven Task continuation with one Worker. Phase 3B-2B
must run independent READY Tasks concurrently in real Git Worktrees, integrate
their accepted results, and release an integration-dependent successor only
after formal integration acceptance.

Existing constraints:

- one Core, EventEngine, Inbox/Dispatcher, Attempt/Budget/Evidence/Gate system;
- approved PlanVersion and Task DAG are the authority for readiness;
- the single-SQLite WorkspaceFence coordinates managed writers;
- Fake Host only; no real DSH or OS isolation claim.

## Decision

1. **Add one approved TaskSpec field, `integrationGate?: Key`.** A gated Task
   stays PENDING through generic readiness and is released only by a durable
   integration acceptance event calling `Core.releaseIntegrationTasks`.
   No second task state machine, queue or event engine is introduced.

2. **Worktrees are real Git worktrees from a trusted repository.** The
   repository identity is the canonical Git common directory, and the base
   commit is verified with Git. Worktrees remain coordination, not an OS
   sandbox, and cannot exclude arbitrary external writers.

3. **Parallelism is bounded by configuration.** `maxConcurrentTasks` slots
   reuse the existing driver. Before a second Task starts, the existing
   `assessParallel` policy must return `PARALLEL_ELIGIBLE`; otherwise the
   driver records a concrete reason and degrades to serial. Parallel capacity
   is proven by real wall-clock execution windows, not by co-existing Session
   rows.

4. **Accepted results are committed per Task branch.** Only accepted artifact
   names or approved expected paths may be committed. Undeclared writes are
   refused and retained for inspection.

5. **Integration is deterministic Git merge plus a real check.** Accepted
   commits merge in approved DAG order. Conflicts are aborted, preserved as
   Evidence, and never auto-resolved. The gate check runs through the existing
   integration evaluator in the Integration Worktree, bound to current Task
   acceptances and artifact hashes.

6. **Integration acceptance is Evidence + event.** A passing gate records an
   `INTEGRATION_ACCEPTANCE` bound to the active PlanVersion, accepted Task ids,
   merge commit, tree and check exit. The existing formal layers are then run
   on the final integrated Worktree; they are not inferred from the individual
   Task tests.

7. **Fail closed on unknown or stale state.** UNKNOWN Operations, conflicting
   merges, inactive plans, changed integrated artifacts and insufficient cleanup
   facts do not release Tasks or delete Worktrees. A new PlanVersion that
   conflicts with the current Worktree ownership is blocked rather than
   reusing the old Worktrees.

## Consequences

- One approved field and one durable release command extend the existing
  contract without a new FSM.
- Parallel execution remains compatible with the shared WorkspaceFence and
  existing budget/security/evidence gates.
- Fake integration acceptance remains TEST_ONLY and cannot be used for real
  production claims.
- Complex semantic merge repair, mid-run replanning and cross-plan Worktree
  reallocation are explicitly deferred to later phases.
