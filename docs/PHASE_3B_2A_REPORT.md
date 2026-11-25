# Phase 3B-2A report

PHASE: 3B-2A — Event-Driven Autonomous Task Continuation
STATUS: **PASS — controlled Fake scope**, with one documented environment gap in the full-regression entry point (Git is not installed on this machine).

## Batch 0 — environment

- `git --version`, `git.exe` and standard install paths: not found. PATH contains no Git directory. No Git executable exists on this machine; the project repository was not initialised.
- `scripts/prepare-pi-sdk.mjs` uses `git apply` to apply the pinned `pi-ai-1.3.0` patch idempotently. The patch is already applied in `node_modules/@earendil-works/pi-ai`, but the script cannot verify/reapply it without Git.
- Therefore `npm run test` cannot execute its prerequisite step. The identical test runner command was executed directly:
  `node --test --test-concurrency=4 ... dist/tests/unit/*.test.js dist/tests/integration/*.test.js`
- No test was deleted, skipped or asserted down; migration and package hashes are unchanged. The gap is isolated to the local Git prerequisite.

## Autonomous execution delivered

- `src/application/autonomy/continuation.ts`: `TaskContinuationDriver` + `TaskContinuationWorker`.
- `src/application/autonomy/checks.ts`: deterministic `artifact-test` (JSON shape + compile-only `.js/.cjs` syntax check, no shell and no code execution).
- `src/application/runtime-host.ts`: opt-in `autoContinuation` composition with `start`, `stop`, `pump`, `settle`, `status`; shutdown stops the worker.
- `src/index.ts`: public exports.
- Ready rules, event chain, identities, failure and recovery: `docs/PHASE_3B_2A_EXECUTION_FLOW.md`; decision: ADR 0017.
- No second queue, event engine, budget ledger, task state machine or agent registry was introduced. Role Invocation, Handoff, Context, Permission, Evidence, Gate, Budget, Fake Adapter and Writer Fence are all reused.

## E2E

- A → B: one `start()`, no second manual dispatch; Task B attempt follows the durable `task.completed` event; 2/2 accepted; 4 settled ACP dispatches; fence generation 4.
- Five-Task DAG (`A → (B,C) → D → E`): one `start()`; 5/5 accepted; B and C released together and executed sequentially; D only after both; 10 agent dispatches and 25 model invocations all succeeded; 10 fence generations released; Project `READY_FOR_HUMAN_ACCEPTANCE` through the existing formal layers. Wall time ≈ 19.5 s; manual prompts after start: 0.
- Reliability: duplicate completion events and repeated result pumping create no new Attempt, Dispatch, Evidence, Gate or cost; UNKNOWN dispatch is never resent; paused project starts nothing; unsupported check blocks only its Task while an independent Ready Task continues; an old PlanVersion event releases nothing in a newer active version.

## Verification

- L1 targeted runs: 2 (A→B + reliability 3/3; DAG/formal 2/2).
- L2 vertical: 1 (Batch C five-Task autonomous delivery, 1/1).
- L3 full: 2 runs. First: 1041 tests, 1039 passed, 2 failed (one flaky loopback transport test that passed in isolation 66/66, plus the Git-dependent preflight). Final: **1041 tests, 1040 passed, 1 failed, 0 skipped** — the single failure is `phase3b1-workspace` `spawnSync git ENOENT`, an environment prerequisite unrelated to this change.
- `npm run build` and `npm run typecheck`: passed.
- Protected hashes: 104/104 tests+migrations and 13/13 migration/package entries unchanged. Migrations 001–010 unchanged; no migration 011.
- Logs: `.test-data/phase3b2a/full-tests-r2.log`, `.test-data/phase3b2a/full-tests.log`, `.test-data/phase3b2a/typecheck.log`, `.test-data/phase3b2a/build.log`.

## Unresolved

- Real DSH / real LLM: not implemented, BLOCKED.
- Multi-worktree isolation and parallel Ready Tasks: not implemented (3B-2B).
- Dynamic replan / long-horizon project coordination: not implemented (3B-3).
- Cost windows and Night Dev: not implemented (3B-4).
- Authenticated human final approval: project remains `READY_FOR_HUMAN_ACCEPTANCE`.
- Production process isolation and cross-database writer exclusion: not proven; the fence remains single-SQLite, single-host.
- One local Git prerequisite blocks the `npm run test` wrapper; the same suite runs directly.

## Next

Phase 3B-2B: isolated worktrees, controlled parallel Ready Tasks, Skill workflow scheduling, merge/conflict detection into Integration Acceptance, and bounded task-level repair policy. Then 3B-3, 3B-4 and Phase 4 real execution.
