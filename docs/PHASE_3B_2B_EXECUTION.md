# Phase 3B-2B execution flow

Phase 3B-2B extends Phase 3B-2A's single-slot continuation with real Git
Worktrees, controlled parallel execution and deterministic integration. It
reuses the existing Core, EventEngine, Inbox/Dispatcher, Attempt, Role
Invocation, Handoff, Context, Evidence, Gate, Budget, Agent Adapter, Writer
Fence and Formal Acceptance services. No second scheduler, task queue, budget
ledger or task state machine exists.

## 1. Additional approved plan metadata

`TaskSpec` now accepts one optional field:

```text
integrationGate?: Key
```

The gate is part of the approved PlanSnapshot and is immutable with the
PlanVersion content hash. A Task carrying this field is never released by
generic predecessor readiness:

- `Core.refreshReadiness` skips it.
- `Core.refreshFromEvent` skips it for `task.completed` and `plan.changed`.
- Only `Core.releaseIntegrationTasks(versionId, gate, key)` may move it from
  `PENDING` to `READY`, and that command is only called by the durable
  `integration-readiness` consumer after `delivery.integration_accepted`.

`integrationGate` is metadata, not a second state machine. All transitions
still use the existing Task state machine and dependency edges.

## 2. Configuration

`autoContinuation` keeps the 3B-2A shape and adds:

```json
{
  "maxConcurrentTasks": 2,
  "worktrees": {
    "repositoryRoot": "<absolute temporary controlled Git repository>",
    "root": "<absolute approved Worktree root>",
    "baseCommit": "<40/64 hex commit>",
    "branchPrefix": "agentflow-task",
    "aliasPrefix": "wt",
    "expectedPathsByTask": { "<task key>": ["<relative path>"] }
  },
  "integration": {
    "root": "<absolute Integration Worktree>",
    "branch": "agentflow-integration/main",
    "check": { "executable": "<absolute executable>", "args": ["-e", "..."], "timeoutMs": 5000 },
    "formal": { "contract": "...", "coverage": "...", "policy": "..." }
  }
}
```

- `maxConcurrentTasks > 1` and any `integration` require `worktrees`; the
  driver rejects the configuration otherwise.
- Worktree aliases must already be inside the approved RoleContract and
  AgentProfile workspace grants. The driver only registers the run-time alias
  after the physical Worktree exists.
- `expectedPathsByTask` is host-owned approval data used by
  `assessParallel`; it is not inferred from model output.

## 3. Worktree provisioning

`GitWorktreeService` (`src/application/workspace/worktrees.ts`) performs:

1. Canonical repository and Worktree root checks.
2. `git rev-parse --show-toplevel` and `git rev-parse --git-common-dir`; the
   repository identity is the canonical Git common directory, not a label.
3. Base commit existence check (`git cat-file -t <commit> == commit`).
4. `git worktree add -b <branchPrefix>/<task>/g<generation> <path> <base>`,
   or an idempotent attach when the branch/Worktree already exists.
5. `preflightWorkspace` re-verifies canonical path, no linked ancestors,
   repository root, base commit, branch ownership and cleanliness.
6. Durable `WORKTREE_BINDING` Evidence recording Task, Attempt, Project,
   PlanVersion, Execution Generation, repository identity, base commit,
   Worktree path, branch, workspace alias, expected modified paths and fences.
7. The workspace host registers the alias to that physical directory; Role
   and Profile permission checks still run on every invocation.

A Worktree is explicitly **coordination, not an OS sandbox**. It cannot exclude
an external manual writer; production process isolation remains unverified.

The base commit of a fresh Task is:

- the configured repository base when it has no approved predecessor;
- otherwise the current Integration Worktree HEAD, but only after every
  predecessor is confirmed merged. Without that confirmation the driver
  records `INTEGRATION_BASE_UNAVAILABLE` and does not start the Task.

## 4. Parallel scheduling

The driver keeps one `pump()` critical section and launches up to
`maxConcurrentTasks` `executeTask` promises.

Ready candidates:

- come from the active approved PlanVersion in snapshot order;
- require all approved task dependencies;
- require no active Attempt other than an explicitly ended one;
- require no `UNKNOWN` external Operation;
- require the existing budget/security checks;
- never retry a failed Task within the same pump.

Before launching a second Task while another is running, the driver builds the
planned isolation contracts and calls the existing `assessParallel`:

- `PARALLEL_ELIGIBLE` → both start;
- `SERIAL_REQUIRED` / `UNKNOWN` → the second Task waits; the concrete reasons
  are recorded in `status().parallelDegradations`.

Each Task keeps its own Attempt, Session, Worktree, writer fence and offline
cost attribution. The driver does not create a queue. The existing
`TaskContinuationWorker` only schedules `pump()` from durable wake signals and
the recovery timer.

### Parallel proof

`status().executionWindows` records real wall-clock start/end intervals per
Task. The Batch A test asserts B and C windows strictly overlap and computes a
peak concurrency of exactly 2. Fake-clock operation timestamps are not used for
this proof.

## 5. Accepted result commit

After the existing ExecutionGate returns the current Task Acceptance:

1. The Worktree is checked with `git status --porcelain`.
2. Every changed path must be an accepted artifact name or an approved expected
   path; an undeclared write is refused and the Worktree is retained.
3. Every accepted artifact must exist in the Worktree.
4. Only those paths are staged and committed with the Task key, Attempt and
   real Git identity.
5. `WORKTREE_RESULT` Evidence records branch, base, commit, tree, parent, file
   hashes and the binding Evidence id.

A rejected commit leaves the Task acceptance intact but prevents integration
and downstream release; no file is silently discarded.

## 6. Controlled Git integration

`GitIntegrationCoordinator` (`src/application/delivery/git-integration.ts`):

1. Verifies the active approved PlanVersion and Run.
2. Ensures the Integration Worktree/branch exists and is clean before merging.
3. Merges only accepted Task commits, in approved DAG order, and only when all
   approved predecessors are already merged.
4. Uses real `git merge --no-ff`; a conflict is detected from unmerged paths,
   recorded as `INTEGRATION_CONFLICT` Evidence, and `git merge --abort` restores
   the pre-merge integration HEAD. Neither side is chosen automatically.
5. Records `INTEGRATION_MERGE` Evidence with Task commit/tree and Integration
   merge commit/tree.
6. For a gate whose tasks are all accepted and merged, runs a real host
   configured command in the Integration Worktree through the existing
   `evaluateIntegration` service. That service revalidates current accepted
   Tasks, artifact hashes, settled operations and PlanVersion, and commits a
   `delivery.integration_evaluated` event/receipt.
7. A passing check produces `INTEGRATION_ACCEPTANCE` Evidence bound to the
   active PlanVersion, gate, Task acceptance ids, their ResultSet snapshot
   digests, artifact hashes, Integration merge commit and tree, plus a
   `delivery.integration_accepted` event.
8. `integration-readiness` consumes that event and calls
   `Core.releaseIntegrationTasks`. Only then does the approved gated Task
   become `READY`.

The gate acceptance is historical once later Tasks advance the Integration
HEAD. `currentEffectiveness` and `status().gates[].current` report `STALE`
instead of pretending the old verification still covers the new baseline.

### Final formal layers

When all Tasks are completed and merged and `integration.formal` is configured,
the coordinator uses the existing `FakeFormalAcceptance` on the **Integration
Worktree**, not the old loose workspace:

- `issue()` observes the final integrated artifacts;
- formal Integration, Milestone and Project records are created;
- Project reaches `READY_FOR_HUMAN_ACCEPTANCE`.

The formal proof remains TEST_ONLY fake-host scoped. `formalEffectiveness()`
returns `STALE` if an integrated artifact changes after acceptance.

## 7. Failure, UNKNOWN and cleanup

- **Worker competition**: a second writer on the same physical Worktree is
  rejected by the existing `WorkspaceFence`; distinct Task Worktrees have
  distinct fence identities.
- **Duplicate events**: the EventEngine Inbox/receipt contract and
  `Core.refreshFromEvent` prevent duplicate Attempts, Evidence or Acceptance.
- **UNKNOWN**: an unresolved Operation keeps its Attempt/Worktree/fence.
  Status reports `UNKNOWN_OPERATION_REQUIRES_RECONCILIATION`; the driver never
  resends. Independent Tasks continue if authorised.
- **Conflict**: Integration remains unaccepted, the gate is not released and
  dependent Tasks stay `PENDING`. Both branches and conflict Evidence remain.
- **PlanVersion switch**: the driver always revalidates the active approved
  version. Old Task/Integration facts cannot accept or release a new version.
  In this phase a new plan may be blocked by Worktree/alias ownership until the
  previous Worktrees are cleared; this is fail-closed, not cross-plan reuse.
- **Cleanup**: `GitWorktreeService.cleanup` requires all of:
  ended Attempt, settled Operations, closed sessions for the alias, no held
  fence, committed result, recorded Integration merge, clean Worktree.
  Otherwise it returns a reason and keeps the Worktree. UNKNOWN never deletes.

## 8. Interfaces

| Interface | Purpose |
| --- | --- |
| `TaskSpec.integrationGate` | approved integration dependency |
| `Core.releaseIntegrationTasks` | durable gate release command |
| `WorktreeConfigSchema` / `GitWorktreeService` | real Git Worktree provisioning and result commit |
| `IntegrationConfigSchema` / `GitIntegrationCoordinator` | merge, real check, gate and formal acceptance |
| `integrationReadinessConsumer` | durable event consumer for gate release |
| `ContinuationStatus.worktrees` / `executionWindows` / `integration` | observable execution and integration facts |
| `autoContinuation.integration` / `autoContinuation.worktrees` | host-owned accessors for audit and tests |
