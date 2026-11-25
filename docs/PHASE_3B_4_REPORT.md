# Phase 3B-4 report

PHASE: 3B-4 — Cost-Aware Night Dev & Cross-Window Autonomous Execution

STATUS: **PASS — Phase 3B-4, Cost-Aware Cross-Window Autonomous Execution, Controlled Fake Scope**

Scope markers:

- **CONTROLLED_FAKE_COST_WINDOW_PASS**: trusted/versioned price windows,
  deterministic scheduling decisions, cross-window/cross-process continuation,
  formal Fake project acceptance and a simulated cost report.
- **REAL_DSH_NOT_VERIFIED**
- **REAL_LLM_BILLING_NOT_VERIFIED**
- **REAL_PROVIDER_SAVINGS_NOT_VERIFIED**
- **PRODUCTION_UNATTENDED_OPERATION_NOT_VERIFIED**

## A. Pricing

- Source: a trusted Host policy referencing a verified `PricingSnapshot` and
  an explicit source reference, verification time and effective range.
- Provider/model: `provider` / `fake/model` in the controlled tests.
- Validity: `effectiveFrom`/`effectiveUntil` are absolute UTC bounds; the source
  snapshot must cover them and be `VERIFIED`.
- Timezone: IANA; all civil weekday/window/holiday rules are evaluated in that
  zone, never in the server-local zone.
- Windows: peak 01:00–04:00 and 06:00–10:00 UTC on weekdays, off-peak outside;
  holiday dates suppress peak. Start inclusive, end exclusive.
- Rates: integer units per 1M tokens using `unitsPerCurrency`; test reference
  off-peak 3000/150000/600000 and peak 6000/300000/1200000 (cache hit / miss /
  output). These are **test data, not permanent DeepSeek rules**.
- Uncertain price: unverified/expired source, out-of-range policy, missing
  holiday calendar inside peak, or no provable window → no discount. A
  DISCOUNT_REQUIRED Task waits and creates a durable request.
- Policy ids are immutable; a changed policy needs a new id. Reusing an id with
  different content is rejected.

## B. Scheduling

- IMMEDIATE: starts when budget/security/routing allow, even at peak.
- DISCOUNT_PREFERRED: starts in a verified discount window, defers otherwise,
  and may start at peak only when an approved deadline is earlier than the next
  window.
- DISCOUNT_REQUIRED: starts only in a verified discount window; otherwise
  `DEFER_UNTIL` or `WAIT_FOR_VERIFIED_PRICE`.
- Urgent execution requires both an approved urgent Task key and an explicit
  authorization reference; the decision records `via=URGENT_AUTHORIZED`.
- Decisions are durable receipts containing policy hash, tier, snapshot id,
  reason, next review time and budget accounts. Duplicate evaluation returns
  the same receipt.
- Timer: a DEFER decision creates one `scheduled_wakeup` Timer with a dedupe
  key. The Timer only wakes; the EventEngine and the existing driver
  re-derive readiness and dependencies.
- Window boundary: time 04:00 is off-peak; 06:00 starts peak. A deferred Task
  has no Attempt, Session, Worktree, fence or paid Operation; an already
  running Task is not forcibly stopped and may finish at the current approved
  price.

## C. Recovery

- Checkpoints use existing durable facts: Project, PlanVersion, Task, Attempt,
  execution generation, Operations, Context Package references, acceptance,
  Handoffs, Worktree/fence state and budget/usage.
- Cross-process: process 1 completed A/B/C and deferred D; process 2 rebuilt the
  Host from SQLite, the persisted Timer fired at the next window, and D/E
  completed. The two PIDs differ.
- Cross-window: 3 peak starts (A/B/C, explicitly IMMEDIATE) and 2 off-peak
  starts (D/E, DISCOUNT_REQUIRED). Deferred D had zero Attempts in process 1.
- UNKNOWN: a lost paid PM model request stays UNKNOWN with its reservation; a
  later window does not re-dispatch it. No fence is released automatically.
- PlanVersion isolation: an old deferred Task is cancelled on activation; its
  Timer cannot start it. The new PlanVersion evaluates its own Tasks and its
  Role Contracts are updated by the trusted host before activation.

## D. Cost accounting

All cost continues through ModelGateway → BudgetService → reservations →
Ledger → PricingSnapshot. No second ledger exists.

Cross-process five-Task run (simulated, controlled Fake model):

| Metric | Value |
| --- | --- |
| settled Ledger entries | 25 |
| actual attributed units | 185 |
| UNKNOWN units | 0 |
| unsettled reservations at report | 0 |
| Cost per Accepted Deliverable | 37 units |
| rework units / ratio | 74 / 0.40 |
| accepted / submitted Tasks | 5 / 5 |
| models | `provider/fake/model` |
| roles | PM / Planner / Builder / Reviewer attribution present |
| Task / Attempt attribution | present in the JSON report |

Rework is attributed by the invocation ids stored in `AUTONOMY_REPAIR`, not by
clock timestamps, so a Fake Clock cannot misattribute all cost as rework.
`UNKNOWN` reservations are reported separately and never inserted as zero.

Non-token tool charges: this controlled Fake host does not price
`AGENT_DISPATCH` or other tool operations, so they are not included in the
monetary units. That is explicit, not a zero-cost assumption. A future real
provider must add per-request tool charges to the same Ledger.

## E. Night Dev Report

The report is generated from durable facts as JSON and Markdown. It includes:

- Project and PlanVersion, generation time.
- Current Milestones and accepted Task keys.
- Integration/Formal/Project status.
- Accepted outcome commits and artifact names.
- Models and role/task cost attribution.
- Simulated cost category (never a real bill).
- Price window starts, deferred/waiting/blocked counts, utilization and the
  next discount window.
- Delayed Tasks and currently waiting Tasks.
- Repair rounds, rework cost and rework ratio.
- UNKNOWN Operations and Human Action Requests.
- Accepted Task, human intervention and recovery rates.

## F. E2E

Scenario 1 (cross-process, L2):

- One approved five-Task project; `start()` once per process, no per-Task
  human Prompt.
- A/B/C accepted and integrated in process 1; D was released by Integration
  Acceptance but deferred by the price policy.
- Process 2 at the next window completed D/E and Formal Integration/Milestones/
  Project reached `READY_FOR_HUMAN_ACCEPTANCE`.
- Manual Task prompts added by a human: **0**.
- Final integrated tree: `bb4c6acfa04880b15e2effcad16c24da5b1b1e1d`; final
  merge `62bb550080c54dfac3fdc9aa5bcb344dc23ad344`.
- B/C Integration Acceptance: merge `7cecfd4f…`, tree `b8781141…`.
- Base commit `e37ec51072661d8d9c5c485f84514e4850fe4d35`.

Scenarios 2–6:

- Urgent peak Task: `START_NOW` at peak with explicit authorization.
- Invalid/expired price/missing holiday: no execution, durable request.
- UNKNOWN + window switch: no resend, report PARTIAL/UNKNOWN, unknown cost
  reported separately.
- Plan switch while deferred: old Timer cannot start the cancelled old Task;
  the new PlanVersion runs under its own approval and Role Contracts.
- IMMEDIATE vs DISCOUNT_PREFERRED on identical tasks: same accepted count and
  token usage; simulated cost ratio 1.95–2.05 (approximately 2×); this is a
  Fake arithmetic result, not a real provider saving.

## G. Verification

- L1:
  - Batch A pricing/scheduling: `phase3b4-pricing.test` — 9/9 pass.
  - Batch B cross-window: `phase3b4-cross-window.test` — 3/3 pass.
  - Batch C cost report is covered by the same cross-window file; 3/3 pass.
- L2:
  - In-process five-Task across two windows: 1/1 pass.
  - Cross-process five-Task across two windows: 1/1 pass.
- Existing 3B-2A/3B-2B directed suites re-run unchanged: 13/13 pass.
- L3 final regression: **1067 tests, 1067 passed, 0 failed, 0 skipped,
  0 cancelled** (baseline 1054 + 13 new Phase 3B-4 tests). Test concurrency 4.
  L3 was run four times. Two intermediate runs passed 1067/1067. One run had
  two transient existing-suite failures: `model-metering` (loopback
  `TRANSPORT_UNKNOWN`, sent/status null) and `runtime-host-pipeline`
  (`RUNTIME_HEALTH_UNCONFIRMED`). Both files passed 46/46 in isolation with
  concurrency 1, and the final full rerun passed 1067/1067. No assertion was
  changed, deleted or skipped.
- `npm run build`: pass.
- `npm run typecheck`: pass.
- `node scripts/prepare-pi-sdk.mjs` (inside `npm run test`): pass; Git found
  via the existing PATH prefix.
- Migration guard: 001–007 hashes match
  `.test-data/phase03a01/migration-baseline.json`; 008–010 unchanged; no 011.
- Logs: `.test-data/phase3b4/full-tests-rerun.log` (final),
  `.test-data/phase3b4/full-tests-final.log` (transient failure),
  `.test-data/phase3b4/full-tests.log`,
  `.test-data/phase3b4/build.log`, `.test-data/phase3b4/typecheck.log`.
- No existing test was deleted, skipped or asserted down.

## H. Unresolved

- Real DSH: not connected and not verified.
- Real LLM and real provider billing: not verified. The report cost is
  simulated from the controlled Fake model and verified test snapshots.
- Real provider savings: not verified; the comparison is deterministic Fake
  arithmetic with identical token usage.
- Production OS isolation, arbitrary external writer exclusion and
  authenticated human identity: not verified.
- Night Dev real deployment: requires real clock trust, holiday/price feeds,
  provider billing reconciliation, unattended host operation and cost-window
  verification. None of these is claimed.
- Semantic Git conflict repair and cross-Task intelligent replanning remain out
  of scope.

## I. Next phase

Phase 4 — Real Engine Integration & Autonomous Delivery Validation.

## Conclusion

Within the Controlled Fake Scope, an approved project now:

- uses a trusted, versioned price policy and truthful no-discount fallbacks;
- chooses immediate vs deferred execution per Task and records every decision;
- waits without side effects and resumes via the existing EventEngine Timer in
  a separate process;
- never replays UNKNOWN work, never raises its own budget, and never forces a
  running Worker to stop at a window boundary;
- preserves the Task DAG, Role/Budget/Evidence/Fence rules and formal
  acceptance;
- produces a traceable simulated cost and Night Dev report rather than merely
  counting model calls.

It does **not** claim real DSH, real billing, real provider savings,
production unattended operation or Night Dev deployment.
