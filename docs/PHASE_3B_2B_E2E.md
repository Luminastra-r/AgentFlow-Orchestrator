# Phase 3B-2B E2E

All tests use a temporary controlled Git repository created inside the test
directory. The user's project is not a Git repository and was not initialised,
reset or cleaned. No real DSH, real model or Night Dev path is used.

## Commands

```powershell
$env:PATH = 'C:\Program Files\Git\cmd;' + $env:PATH
npm run build
npm run typecheck
node --test --test-concurrency=1 dist/tests/integration/phase3b2b-parallel.test.js
node --test --test-concurrency=1 dist/tests/integration/phase3b2b-integration.test.js
node --test --test-concurrency=1 dist/tests/integration/phase3b2b-reliability.test.js
npm run test
```

The PATH prefix is required only because the current Trae shell inherited a
stale environment. The machine PATH already contains `C:\Program Files\Git\cmd`.

## Batch A — real parallel Worktrees

`tests/integration/phase3b2b-parallel.test.ts` (1/1 pass)

- DAG: `files → (files2, files3)`, `maxConcurrentTasks = 2`.
- One `start()`, no second manual dispatch.
- All three Tasks reach `COMPLETED` with current Task Acceptance.
- Three distinct real Worktree paths and branches; B/C share the A-integrated
  base commit, which is not the repository initial commit.
- Every Task branch has an accepted `WORKTREE_RESULT` commit.
- B's Worktree contains `files2.json` and not `files3.json`; C is symmetric.
- Real wall-clock B/C execution windows overlap; measured peak concurrency is 2.
- Both writer fences are in distinct physical identities and end `RELEASED`.
- Evidence and budget entries remain attributed to their own Attempt/Task.
- No `SERIAL_REQUIRED` degradation was recorded for the disjoint B/C scopes.

## Batch B — Integration and D release

`tests/integration/phase3b2b-integration.test.ts` (1/1 pass)

One run of the five-Task DAG:

```text
files → (files2, files3) → files4 → files5
```

`files4` is approved with `integrationGate = integration`. The test only calls
`start()` once. Observed event ordering:

1. `files2` and `files3` reach `COMPLETED`.
2. A real `delivery.integration_evaluated` check runs in the Integration
   Worktree and exits `CHECKS_PASSED`.
3. `delivery.integration_accepted` is committed.
4. `files4` receives `task.ready` only after that event; its `attempt.created`
   follows the ready event.
5. `files5` follows `files4`'s durable completion and is dispatched
   automatically.
6. Existing Fake Formal Integration, Milestones (`MODEL`, `FEATURE`,
   `DELIVERY`) and Project records are created on the final integrated root.
7. Project record: `READY_FOR_HUMAN_ACCEPTANCE`.

One final directed run (the concrete commit identities vary per run because
each run has a new temporary repository):

| Fact | Identity |
| --- | --- |
| repository base | `95728cdf5423e4ee27259cf0d86ca4562d19e0a1` |
| A Task commit / integration merge | `6f323cd8...` / `c09731df6bca80125af7ff892be6519e279e0ff1` |
| B Task commit / integration merge | `6ea8a249...` / `d98fc1bdf4ff735a6aa075eaab0c5a42d66771a2` |
| C Task commit / integration merge | `f08878bb...` / `b08ff345a5db130d233b200a63364404147518bb` |
| B/C gate acceptance merge / tree | `b08ff345...` / `8923d7595c9d92d7506e979d4792063aeda7619c` |
| D Task commit / integration merge | `cf5de041...` / `a35c5dcc00dc9956857326055807bbcb13f1f9fd` |
| E Task commit / integration merge | `2096a009...` / `e86084827a1179c612d190e00a21d0bd6e10fa2d` |
| final Integration tree | `9fab8cec993dadcfc34f5cab61b3b9bdf9d2968c` |

Other Batch B facts:

- Five Task Worktrees plus one Integration Worktree plus the main repository
  Worktree are listed before cleanup: 7 entries.
- The final Integration root contains all five accepted artifacts, including
  `files5.json` with the README source.
- The B/C gate acceptance is later reported `STALE` because D/E advanced the
  Integration HEAD; this prevents the old B/C verification from being claimed
  as current for the final tree.
- After all final layers pass, changing an integrated artifact makes
  `formalEffectiveness()` return `STALE`.
- Cleanup removes all five Task Worktrees only after committed results, settled
  operations, closed writers, released fences and recorded merges.
- Manual additional Task prompts after `start()`: 0.

## Batch C — necessary failures and recovery

`tests/integration/phase3b2b-reliability.test.ts` (6/6 pass)

| Case | Result |
| --- | --- |
| C1 overlapping declared scopes | `SERIAL_REQUIRED` with `Overlapping modified paths`; B/C windows do not overlap; both still complete; two writers on one physical path are rejected by the shared fence |
| C2 duplicate completion events | Replaying the durable A completion twice creates no Attempt, Dispatch, Evidence, Gate or cost |
| C3 Worker UNKNOWN | B's dispatch Operation stays `UNKNOWN`, `dispatchCount = 1`, never resent; independent C completes; B Worktree/fence retained; cleanup refuses |
| C3b process crash | The Fake ACP process exits during B's builder prompt; dispatch remains `UNKNOWN` with one attempt and no replay; Worktree retained |
| C4 integration conflict | Real Git conflict on `shared.json`; conflict Evidence retained; Integration never `ACCEPTED`; D remains `PENDING`; both accepted Task commits retained |
| C4 unit | A real `mergeBranch` conflict returns `CONFLICT`, aborts, leaves Integration HEAD and the accepted B content unchanged, and keeps the C branch |
| C5 PlanVersion switch | v3 activated while B/C run; no v3 Task completes, no v3 acceptance or `delivery.integration_accepted`; old facts cannot be imported |
| C6 cleanup | Success path removes only fully settled and merged Worktrees; UNKNOWN refuses deletion |

The C5 result is fail-closed: a new plan cannot reuse the previous Worktree
aliases/branches while the old run owns them. The phase therefore proves
isolation, not mid-run re-allocation of a new plan; that remains a later phase
capability.

## Verification summary

- L1 final directed suites: 3 (`phase3b2b-parallel` 1/1,
  `phase3b2b-integration` 1/1, `phase3b2b-reliability` 6/6).
- L2 vertical: 1 five-Task one-start run (`phase3b2b-integration`), also
  included in L1's summary; no extra manual dispatch.
- L3: five completed full `npm run test` runs. One intermediate run had a
  single transient existing loopback-transport failure
  (`cross-role-safety`, `TRANSPORT_UNKNOWN` with no status); it passed 4/4 in
  isolation and the final full rerun passed **1049 tests, 1049 pass, 0 fail,
  0 skipped**. Earlier runs passed 1048/1048 and 1049/1049 while the final
  crash/fence case and integration provenance fields were being added.
- Existing 3B-2A targeted suites were re-run unchanged before the new tests:
  5/5 pass.
- `npm run build` and `npm run typecheck`: pass.
- Full log: `.test-data/phase3b2b/full-tests.log`; build/typecheck:
  `.test-data/phase3b2b/build.log`, `.test-data/phase3b2b/typecheck.log`; TAP:
  `.test-data/latest-tests.tap`.
