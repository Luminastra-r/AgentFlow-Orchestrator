# Phase 3B-2B report

PHASE: 3B-2B — Event-Driven Parallel Engineering and Trusted Integration

STATUS: **PASS — Phase 3B-2B, Controlled Fake Parallel Engineering Scope**

Scope marker:
- **CONTROLLED_FAKE_PARALLEL_PASS**: real Git Worktrees, Fake Workers, controlled Git integration, automatic successor release and formal Fake project acceptance.
- **REAL_DSH_NOT_VERIFIED**
- **PRODUCTION_PARALLEL_NOT_VERIFIED**
- **NIGHT_DEV_NOT_IMPLEMENTED**

The first marker is not evidence for the other three.

## Git environment

- Git is installed: `git version 2.56.0.windows.4`.
- Executable: `C:\Program Files\Git\cmd\git.exe`.
- Machine PATH contains `C:\Program Files\Git\cmd`.
- The current Trae shell inherited a stale PATH without Git. All final commands
  prefix that directory; no system or user environment was altered.
- `node scripts/prepare-pi-sdk.mjs` returns 0 when Git is on PATH, so the
  original `npm run test` prerequisite is restored.
- `d:\project\AgentFlow Orchestrator` is **not** a Git repository. It was not
  initialised, reset or cleaned. All Worktree and merge tests use temporary
  controlled repositories. The project repository capability remains
  NOT_AVAILABLE until the user supplies a trusted Git worktree.

## Parallel delivery

- Configured and observed maximum Worker concurrency: **2**.
- Batch A: real Worktrees for `files`, `files2`, `files3`; B/C share the same
  A-integrated base; real wall-clock windows overlap; measured peak concurrency
  is 2.
- Batch B five-Task run: A → (B,C) → D → E; B/C overlap; max concurrency 2.
- The scheduler remains the existing `TaskContinuationDriver`; it gained slots,
  not a new queue. READY is still derived from the approved PlanVersion, DAG,
  Attempt and execution facts.

## Worktrees

- Source: one temporary controlled Git repository per test run, created with
  `git init -b main`, an initial commit and a local committer identity.
- Batch B: 5 Task Worktrees + 1 Integration Worktree + 1 main Worktree = 7
  listed before cleanup.
- Each Task Worktree binds Project, PlanVersion, Task, Attempt, Execution
  Generation, repository identity (canonical Git common directory), base
  commit, branch, path, workspace alias, expected paths and writer binding.
- Task branch commits contain only accepted artifacts or approved expected
  paths. Undeclared writes are refused.
- Worktrees are coordination, **not an OS sandbox**, and do not exclude manual
  external writers.

## Integration identities

One final Batch B directed run, with a fresh temporary repository:

| Fact | Commit / Tree |
| --- | --- |
| base | `95728cdf5423e4ee27259cf0d86ca4562d19e0a1` |
| A result / merge | `6f323cd8...` / `c09731df6bca80125af7ff892be6519e279e0ff1` |
| B result / merge | `6ea8a249...` / `d98fc1bdf4ff735a6aa075eaab0c5a42d66771a2` |
| C result / merge | `f08878bb...` / `b08ff345a5db130d233b200a63364404147518bb` |
| B/C integration acceptance | merge `b08ff345...`, tree `8923d7595c9d92d7506e979d4792063aeda7619c` |
| D result / merge | `cf5de041...` / `a35c5dcc00dc9956857326055807bbcb13f1f9fd` |
| E result / merge | `2096a009...` / `e86084827a1179c612d190e00a21d0bd6e10fa2d` |
| final Integration tree | `9fab8cec993dadcfc34f5cab61b3b9bdf9d2968c` |

The run's Integration Worktree HEAD after E is
`e86084827a1179c612d190e00a21d0bd6e10fa2d`.

## Workspace Fence and conflicts

- B/C writer fences use distinct physical Worktree identities. Both end
  `RELEASED` after their managed sessions close.
- A deliberate same-Worktree contention is rejected by the existing
  `WorkspaceFence` (`WORKSPACE_BUSY`), not bypassed.
- Overlapping declared modification scopes produce `SERIAL_REQUIRED` with the
  reason `Overlapping modified paths`; B/C then do not overlap.
- A real Git conflict is aborted, its unmerged paths are recorded as
  `INTEGRATION_CONFLICT` Evidence, Integration HEAD is unchanged, both branches
  remain, and neither side is overwritten.
- Conflict keeps Integration unaccepted and the gated successor `PENDING`.
- A Worker process crash leaves its dispatch `UNKNOWN` with one attempt,
  never replays it, and retains the Worktree for inspection. An unresolved
  sibling does not stop an independent authorised Task.

## Acceptance

- All five Tasks reach `COMPLETED` with current Task Acceptance and current
  ExecutionGate proof.
- B/C are accepted before integration; the integration gate is a separate
  durable acceptance bound to the integrated tree.
- Integration check is a real host-configured process exit
  (`CHECKS_PASSED`), recorded by the existing integration evaluator.
- Final Fake Formal Integration, three Milestones and Project acceptance use
  the final Integration Worktree, not the old loose workspace.
- Project record: `READY_FOR_HUMAN_ACCEPTANCE`.
- Formal acceptance becomes `STALE` after an integrated artifact is changed.
- Each Task still uses the existing single bounded Reviewer→PM→Builder repair
  and must pass the same Task Gate again; there is no cross-Task replanning or
  automatic semantic conflict repair.

## Automatic successor evidence

- `delivery.integration_accepted` precedes D's `task.ready`.
- D's `attempt.created` follows its durable `task.ready`.
- E's `attempt.created` follows D's `task.completed`.
- The test only calls `start()` once; it never calls `core.refreshReadiness`,
  a Dispatcher or another Task dispatch manually.
- Manual additional Task prompts after start: **0**.

## Verification

- L1 final directed suites: **3**.
  - Batch A Worktree/parallel: 1/1.
  - Batch B integration/D release: 1/1.
  - Batch C reliability: 6/6.
- L2 five-Task one-start vertical run: **1**.
- L3 full regression: **5** completed runs; the final run passed.
  - `npm run test`: **1049 tests, 1049 passed, 0 failed, 0 skipped**.
  - One intermediate run had a single transient existing loopback-transport
    failure (`cross-role-safety`: `TRANSPORT_UNKNOWN`, sent, no status). The
    same test passed 4/4 in isolation, and the final full rerun passed
    1049/1049. No product assertion was changed or skipped.
  - `npm run build`: pass.
  - `npm run typecheck`: pass.
  - Logs: `.test-data/phase3b2b/full-tests.log`,
    `.test-data/phase3b2b/build.log`, `.test-data/phase3b2b/typecheck.log`.
- Existing 3B-2A targeted suites were re-run unchanged: 5/5 pass.
- No test was deleted, skipped or asserted down.
- Migration 001–007 hashes match
  `.test-data/phase03a01/migration-baseline.json`; 008–010 were not modified;
  no migration 011. Package and SDK patch files were not modified.

## Fake / real boundary

- Fake ACP peer, Fake model host, deterministic artifact checks, Fake
  Integration/Final acceptance and test-only Worktrees are all controlled
  Fake scope.
- Not verified: real DSH execution, real model calls, real OS isolation,
  arbitrary external writer exclusion, production authorisation, real merge
  semantic repair, cost windows and Night Dev.
- A Fake Skill call still does not mean a real DSH Skill executed; this phase
  did not install or claim a second Skills platform. The existing Role/Skill
  Workflow Policy was reused unchanged; no Fake Skill Adapter invocation was
  added and no real DSH Skill execution is claimed.

## Remaining gaps

- Real DSH, real models and real tools: not verified (Phase 4).
- Production process/OS isolation and external writer exclusion: not verified.
- Complex semantic merge repair and cross-Task intelligent replanning: not
  implemented (3B-3).
- A new PlanVersion activated while the old run owns Worktree aliases is
  fail-closed; mid-run re-allocation/cleanup policy remains for 3B-3.
- Night price-window scheduling and cost-aware deferral: not implemented
  (3B-4).
- Authenticated human final approval remains outside this phase; the project
  stops at the legal Fake `READY_FOR_HUMAN_ACCEPTANCE` record.
- The current Trae shell needs a PATH prefix until it is restarted; the
  machine-level Git installation and PATH are correct.

## Conclusion

**PASS — Phase 3B-2B, Controlled Fake Parallel Engineering Scope**

The core question is answered within the controlled scope: AgentFlow can run
multiple independent accepted-development Tasks in real Git Worktrees,
integrate their accepted commits deterministically, run a real integration
check, record formal layered acceptance on the integrated baseline, and start
the dependent Task without another human prompt. All of that remains Fake
execution and Fake acceptance proof, not a real production delivery claim.
