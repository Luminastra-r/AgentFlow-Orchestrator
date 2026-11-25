# Phase 3B-3 report

PHASE: 3B-3 — Long-Running Project Coordination & Bounded Replanning

STATUS: **PASS — Phase 3B-3, Long-Running Coordination & Bounded Replanning, Controlled Fake Scope**

Scope markers:

- **CONTROLLED_FAKE_COORDINATION_PASS**: event-triggered PM decisions, bounded
  repair, durable human escalation, Safe Drain, trusted plan approval, cross-
  process SQLite recovery and two controlled Fake end-to-end scenarios.
- **REAL_DSH_NOT_VERIFIED**
- **REAL_LLM_COST_NOT_VERIFIED**
- **PRODUCTION_SECURITY_NOT_VERIFIED**
- **NIGHT_DEV_NOT_IMPLEMENTED**

The first marker is not evidence for the other four.

## A. Delivery

### PM event coordination

- One `pm-coordination` EventEngine consumer subscribes to `task.blocked`,
  `task.failed`, `operation.unknown` and `operation.manual_review`.
- It makes no model call and runs no timer; decisions are deterministic over
  persisted facts and stored exactly once in the Consumer Inbox.
- The driver materializes Inbox results into `CoordinationDecision` receipts:
  project, PlanVersion, trigger event, affected Tasks, observed facts, decision
  type, reason, authorization reference, evidence references, proposed next
  action and idempotency key.
- Every bounded repair is audited as `REQUEST_BOUNDED_REPAIR` before the repair
  prompt. Exhaustion records `WAIT_FOR_HUMAN` plus either
  `CONTINUE_INDEPENDENT_TASKS` or `REQUEST_PLANNER_DIAGNOSIS`.
- Five-task full run: 5 repairs → 5 `REQUEST_BOUNDED_REPAIR` decisions,
  0 human escalations, 10 non-accepted gates (5 autonomous probes + 5 reviewer
  rejections), 5 accepted Task gates.

### Bounded repair

- `RepairPolicy` supports per-Task, per-Task override, per-Run and per-Attempt
  limits. Values are configurable and never raised by the PM.
- Each repair writes one `AUTONOMY_REPAIR` Evidence before any repair prompt;
  crash replay reuses the same key, so cost/usage is not double counted.
- Exhaustion stops the affected Task only. The Builder is not called again and
  the Task stays `BLOCKED` with an explicit reason.
- Only an authenticated-by-host `HUMAN_ACTION_RESOLUTION` with
  `AUTHORIZE_REPAIR` may transition `BLOCKED → READY`; it adds only the
  explicitly authorized repair count. Attempt limits still apply.

### Planner proposal and approval boundary

- A proposal validates the snapshot, creates only a DRAFT PlanVersion and
  records preserved acceptances, re-executed Task keys, invalidated
  acceptances, new dependencies, risks and required approvals.
- Activation without a `PLAN_APPROVAL` Evidence from `HUMAN_CONFIRMATION` is
  rejected; the active version stays unchanged.
- With the explicit approval, the existing `approveVersion` / `activateVersion`
  commands are used. No second plan registry or auto-approval exists.

### Safe Drain and Worktree reallocation

- Activation records `PLAN_DRAIN_INTENT`; the driver refuses new starts for the
  outgoing version.
- Accepted, integrated Tasks with settled Writers and released fences are
  cleaned and their paths can be re-allocated.
- Running Tasks with unresolved Operations become `UNKNOWN` Attempts and
  `BLOCKED` (quiescent) Tasks; their Worktrees, fences and Operations remain.
- Blocked/unknown/held resources are quarantined and never auto-deleted.
- Task branches are bound to the PlanVersion; a released path is re-provisioned
  on a new branch from the current integrated baseline. Old commits and old
  Evidence remain referenceable and are not re-attributed.
- Integration merge/conflict/acceptance memory is cleared per PlanVersion.

### Cross-process project recovery

- `ProjectCoordinator.view()` rebuilds the Project Coordination View from
  SQLite only: plan/version, milestones, Ready/Running/Blocked/Completed Tasks,
  open Human Actions, pending Handoffs, UNKNOWN Operations, Worktree + fence +
  writer state, accepted outcomes, pending integration gates, budget, recent
  Incidents and next legal action.
- The recovery test runs the real Host in two separate Node processes over one
  database. The second process has a different PID, rebuilds the view, resolves
  one trusted Human Action, resumes a Task with a new Attempt, and completes
  it plus a dependent Task. The UNKNOWN Worktree, fence and human request are
  preserved and no external request is replayed.

## B. End-to-End

- Scenario 1 (`phase3b2b-integration`): one `start()`; A → B/C parallel →
  controlled Git integration → Integration Acceptance → D → E → Milestones →
  Project. All five Tasks accepted, formal project
  `READY_FOR_HUMAN_ACCEPTANCE`, 0 manual Task prompts.
- Scenario 2a (`phase3b3-replan`): v2 exhaustion, Planner proposal, one explicit
  human approval, Safe Drain (released `files`; `files2` blocked; `files3`
  UNKNOWN quarantined), v3 activation, re-allocation of the released path,
  v3 `files`/`files4` completion and v3 `files3` blocked.
- Scenario 2b (`phase3b3-recovery`): process 1 blocks a Task and leaves an
  UNKNOWN Operation; process 2 restores the view, resolves the escalation,
  retries in the settled Worktree and completes safe work without replaying
  the lost external request.

## C. Reliability

- Duplicate blocked/completion events add no Attempt, repair, decision or
  human request.
- UNKNOWN Operations keep `dispatchCount` unchanged and never release fences.
- Old PlanVersion events/results cannot create acceptance for the new plan.
- Released Worktree reallocation preserves old evidence and creates new branch
  history; UNKNOWN Worktrees stay quarantined.
- Budget, usage and Evidence counts are monotonic across a restart; hard limits
  are unchanged.
- A paused project starts no new Task or operation.

## D. Verification

- L1:
  - Batch A: `phase3b3-coordination.test` — 3/3 pass.
  - Batch B: `phase3b3-replan.test` — 1/1 pass.
  - Batch C: `phase3b3-recovery.test` — 1/1 pass.
- L2:
  - Scenario 1 five-Task formal project — 1/1 pass.
  - Scenario 2 replan + Safe Drain — 1/1 pass; cross-process recovery — 1/1 pass.
- Existing Phase 3B-2A/3B-2B directed suites re-run unchanged (14 tests, 14
  passed), including parallel overlap, conflict, UNKNOWN and pause cases.
- L3 full regression: **1054 tests, 1054 passed, 0 failed, 0 skipped, 0
  cancelled** (baseline 1049 + 5 new Phase 3B-3 tests). Test concurrency 4.
- `npm run build`: pass.
- `npm run typecheck`: pass.
- `node scripts/prepare-pi-sdk.mjs` (inside `npm run test`): pass; Git 2.56.0.4
  found via `C:\Program Files\Git\cmd`.
- Migration guard: 001–007 hashes match `.test-data/phase03a01/migration-baseline.json`;
  008–010 were not modified; no 011. Package and SDK patch files unchanged.
- Logs: `.test-data/phase3b3/full-tests.log`, `.test-data/phase3b3/build.log`,
  `.test-data/phase3b3/typecheck.log`.

## Integration identities (five-Task full run)

Temporary controlled repository; base commit `9752169d00206134c0ae5659926fe1ccce4f8dce`.

| Fact | Commit | Tree |
| --- | --- | --- |
| files result | `4068293e93a8d8040b428f215cf6984a4eff3c63` | `75dcc771e4bc47b0fc6095fae240c37bdd86a6f8` |
| files merge | `c3589d4745cb55356c016a56c98844bde9808bca` | `75dcc771…` |
| files2 result | `28209807df62da6e6ae7b4c802f74663850655d1` | `0e54e34d…` |
| files3 result | `3830155eaf0cf27db7fc833d76cceae0361c3066` | `f5c239cd…` |
| B/C integration acceptance | `f31d29ad43a03874a9906a63e78e4ed54b82f010` | `8923d7595c9d92d7506e979d4792063aeda7619c` |
| files4 result / merge | `35560b58d5079ef3281805635ae9fbba9545c74e` | `8f527fb7…` |
| files5 result / final merge | `7097ff117e431f9bf1211738ade66aa313e8e0e4` | `9fab8cec993dadcfc34f5cab61b3b9bdf9d2968c` |

Worktrees: one temporary Git repository per test run; the five-Task run lists
7 entries before cleanup (main + 5 Task Worktrees + 1 Integration Worktree).
Maximum Worker concurrency configured and observed: **2**.

## E. Efficiency and coordination metrics

Five-Task full run: 5 accepted Tasks, 5 bounded repairs, 5
`REQUEST_BOUNDED_REPAIR` decisions, 0 human escalations, 0 manual Task prompts,
configured/observed Worker concurrency 2, 7 Git Worktrees before cleanup.

Coordination scenarios: 3 A-scenario Tasks exercised; 2 independent Tasks
continued while another was blocked; 1 per-Run repair exhaustion; 2 durable
human escalations in the recovery run; 1 trusted human plan approval and 1
trusted human repair authorization; 1 Safe Drain with 1 released and 2
quarantined Worktrees; 2 cross-process runs; 0 replayed external operations;
0 forced deletion of UNKNOWN Worktrees.

- Development agents used: 1 (Trae single agent).
- Test runs: Batch A 2 directed runs (after fixes), Batch B 3 directed runs,
  Batch C 4 directed runs, existing 3B-2A/3B-2B directed batch 1 run
  (14 tests), full regression 2 runs. Both full runs passed 1054/1054; the
  second ran after the final test-only cleanup, so the recorded L3 result is
  from the final code state.
- Documentation: 3 phase documents + 1 ADR + `TASK_STATE_MACHINE.md` note.
- No test was deleted, skipped or asserted down.

## Fake / real boundary

- Fake ACP peer, Fake model host, deterministic artifact checks, Fake
  Integration/Formal acceptance and temporary Worktrees are controlled Fake
  scope.
- The existing Role/Skill Workflow Policy was reused unchanged. No Fake Skill
  Adapter invocation was added in this phase; a Fake Skill call would still not
  prove that a real DSH Skill executed, and no real DSH Skill is claimed.
- PM decisions are deterministic or Fake-model outputs. No real LLM pricing or
  cost saving is claimed.

## F. Unresolved

- Real DSH execution, real model calls and real provider billing: not verified.
- Production OS isolation and arbitrary external writer exclusion: not verified.
- Authenticated human identity and a real human approval endpoint: the current
  reply interface is a trusted host call, not authenticated identity.
- Complex semantic Git conflict repair and cross-Task intelligent replanning:
  not implemented; the proposal is bounded and human-approved.
- The Project Coordination View is a read-only projection; there is no UI or
  push notification channel.
- Night Dev price windows and cost-aware deferral: not implemented (Phase 3B-4).

## G. Next phase

Phase 3B-4 — Cost-Aware Night Dev.

## Conclusion

Within the Controlled Fake Scope, AgentFlow now:

- reacts to durable Task failure/UNKNOWN events instead of polling an LLM;
- keeps repair strictly bounded and auditable, without raising its own budget;
- escalates to a durable Human Action Request when automatic action stops;
- lets a Planner propose but never activate a new PlanVersion;
- drains an old plan safely, reallocates only provably released Worktrees and
  keeps UNKNOWN resources quarantined;
- rebuilds project coordination from SQLite in a new process and continues only
  safe authorized work.

It still does not claim real autonomous delivery, real cost savings, production
security or Night Dev.
