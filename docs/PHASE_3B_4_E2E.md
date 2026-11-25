# Phase 3B-4 end-to-end scenarios

All scenarios use the Controlled Fake Host: Fake ACP peer, Fake model HTTP
server, Fake Clock, temporary Git repository and TEST_ONLY Formal acceptance.
No real provider bill or Night Dev deployment is claimed.

## Scenario 1 — five Tasks across two price windows, one process per window

Tests:

- `tests/integration/phase3b4-cross-process.test.ts` (L2, two Node processes)
- `tests/integration/phase3b4-cross-window.test.ts` (in-process repeat)

DAG: `files → (files2, files3) → files4 (integration gate) → files5`.

Policy: UTC, peak 01:00–04:00 weekdays, off-peak otherwise, verified test
source and rates.

1. Process 1 starts at Tuesday 02:00 UTC with `start()` called once.
2. A/B/C are approved `IMMEDIATE`; they run at peak and are accepted.
3. B/C accepted commits merge; the integration gate accepts and releases D.
4. D (`DISCOUNT_REQUIRED`) is evaluated at peak, records `DEFER_UNTIL`
   at 04:00 and creates a `scheduled_wakeup` Timer. No Attempt, Session,
   Worktree or paid Operation exists for D.
5. Process 1 writes its result and exits.
6. Process 2 starts at 04:00:01 UTC. The persisted Timer is due; the driver
   re-checks plan, Task readiness, role routing, budget and price freshness,
   then starts D.
7. D and E are accepted, merged, and Formal Integration/Milestones/Project run
   on the final integration Worktree.

Observed facts (cross-process run):

| Fact | Value |
| --- | --- |
| base commit | `e37ec51072661d8d9c5c485f84514e4850fe4d35` |
| A / merge | `f7e89cc1…` / `17316a4e…` |
| B / merge | `6c719acc…` / `b91fcfa3…` |
| C / merge (B/C integration acceptance) | `acf1589e…` / `7cecfd4f…`, tree `b8781141…` |
| D / merge | `305541ac…` / `70fd8376…` |
| E / merge (final) | `f21e3163…` / `62bb5500…`, tree `bb4c6acf…` |
| accepted Tasks | 5 / 5 |
| Formal status | `READY_FOR_HUMAN_ACCEPTANCE` |
| Worker concurrency | 2 |
| Task prompts added by a human | 0 |
| process 1 PID → process 2 PID | distinct |
| price starts | 3 peak (A/B/C) + 2 discount (D/E) |
| utilization | 0.4 |
| settled Ledger entries | 25 |
| simulated actual units | 185 |
| cost per accepted deliverable | 37 units (simulated) |
| UNKNOWN units | 0 |
| repair rounds | 5 |
| rework attribution | by repair invocation ids |

Assertions in the test include: D has no Attempt in process 1; D's DEFER
decision has nextReviewAt 04:00; the second process has a new PID; D/E have
SUCCEEDED Attempts; all five Task acceptances exist; Formal status is
`READY_FOR_HUMAN_ACCEPTANCE`; the report has 5 accepted Tasks, 3 peak and 2
discount starts, positive simulated actual cost and the Night Dev markdown.

## Scenario 2 — urgent Task at peak

Test: `phase3b4-pricing.test.ts` (`an explicitly urgent Task starts at peak`).

- Task policy is `DISCOUNT_REQUIRED`, peak time.
- Host config lists the Task as urgent with
  `urgentAuthorizationReference = URGENT-INCIDENT-42`.
- Decision is `START_NOW`, tier `PEAK`, `via=URGENT_AUTHORIZED`, reference
  recorded.
- Budget and Security checks still run; no limit is raised.

## Scenario 3 — price invalid

Tests: policy/evaluator units + `an expired price policy never starts …`.

- Expired policy/source, unverified source, missing holiday calendar inside
  peak, or no provable window → `WAIT_FOR_VERIFIED_PRICE`.
- DISCOUNT_REQUIRED creates no Attempt and no external Operation, and raises a
  durable Human Action Request.
- The model route is not changed and no discount is assumed.

## Scenario 4 — UNKNOWN and window switch

Test: `phase3b4-cross-window.test.ts` (`UNKNOWN paid model operation`).

- A paid PM model invocation loses its HTTP response.
- The Operation is UNKNOWN; the reservation becomes UNKNOWN; a Human Action
  Request is recorded.
- The cost report is `PARTIAL`/`UNKNOWN`, `unknownUnits > 0`, and the
  per-deliverable metric is `null` rather than zero.
- Advancing to the next window does not re-dispatch the lost request; the
  UNKNOWN reservation and fence remain conservative.

## Scenario 5 — plan switch while deferred

Test: `phase3b4-pricing.test.ts` (`a deferred old-plan Task cannot be started
by its timer…`).

- The old Task is deferred at peak with no Attempt.
- A new approved PlanVersion is activated; the old Task becomes `CANCELLED`;
  new Task ids are authorized by new Role Contract versions.
- The old Timer fires after the clock enters the discount window; it cannot
  start the old Task.
- The new PlanVersion's Task is evaluated with the same policy and starts
  normally.

## Scenario 6 — immediate vs discount-preferred comparison

Test: `phase3b4-cross-window.test.ts` (`IMMEDIATE and DISCOUNT_PREFERRED …`).

Same two Tasks, same model, same Fake token usage:

| Metric | IMMEDIATE at peak | DISCOUNT_PREFERRED |
| --- | --- | --- |
| accepted Tasks | 2 | 2 |
| starts | 2 peak | 2 discount |
| deferred | 0 | 2 |
| simulated actual cost | A | ≈ A / 2 |
| peak/off-peak ratio | — | 1.95–2.05 |

The test asserts the ratio window. This is a deterministic Fake simulation;
real provider savings require Phase 4 bill reconciliation.

## Failure matrix (new behaviour only)

| Case | Test | Result |
| --- | --- | --- |
| Low-price window | pricing units | `START_NOW` |
| High-price window | pricing driver | `DEFER_UNTIL`, no Attempt/Operation |
| Urgent peak | urgent driver | `START_NOW` with explicit reference |
| Expired source | expiry driver | `WAIT_FOR_VERIFIED_PRICE`, no execution |
| Missing holiday | policy units | `UNKNOWN`, no discount assumption |
| Budget insufficient | evaluator units | `BLOCKED_BY_BUDGET` |
| Role routing unavailable | evaluator units | `HUMAN_APPROVAL_REQUIRED` |
| Different model calendars | policy units | different tiers at the same instant |
| IANA timezone | policy units | America/New_York peak evaluated at the correct UTC instant |
| Cross-midnight window | policy units | 22:00–02:00 owned by the listed weekday, tail included |
| Window boundaries | policy units | 04:00 exclusive, 06:00 inclusive |
| Timer wake | driver | re-evaluates and starts |
| Window closes mid-run | running driver | Task completes; no forced cancel or retry |
| Old plan timer | plan-switch driver | old Task stays CANCELLED |
| UNKNOWN request | cost report | no replay; report PARTIAL/UNKNOWN |
