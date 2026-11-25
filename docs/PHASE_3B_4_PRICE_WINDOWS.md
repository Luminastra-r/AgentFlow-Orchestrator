# Phase 3B-4 price windows and scheduling design

## Scope

Cost-aware cross-window execution over the existing Project, PlanVersion,
EventEngine, Timer, Budget, Ledger, Worktree and Acceptance systems. Controlled
Fake Host only.

New modules:

- `src/application/pricing/price-windows.ts` — trusted policy, calendar,
  segment derivation and PricingSnapshot projection.
- `src/application/autonomy/cost-scheduling.ts` — evaluator, durable decisions,
  timers and escalation.
- `src/application/autonomy/cost-report.ts` — cost and Night Dev report.

No migration 011; migrations 001–010 are unchanged.

## Policy

`PriceWindowPolicyInput`:

| Field | Meaning |
| --- | --- |
| `policyId` | Immutable version id. A changed policy needs a new id. |
| `providerId`, `modelId` | Billing identity; must match the source snapshot. |
| `pricingSnapshotId` | Verified source snapshot imported by the Host. |
| `sourceReference`, `verifiedAt` | Where and when the price was verified. |
| `effectiveFrom`, `effectiveUntil` | Absolute policy validity. |
| `timezone` | IANA zone; all civil calendar rules use it. |
| `peakWindows`, `discountWindows?` | Weekday + local start/end windows. |
| `holidayCalendarReference`, `holidayDates` | Peak exclusions; missing data is not a discount. |
| `verificationStatus` | VERIFIED / UNVERIFIED. |
| `currency`, `unitsPerCurrency`, `priceUnit` | Integer unit encoding. |
| `rates.peak`, `rates.offPeak` | cache hit, cache miss and output units per 1M tokens. |
| `policyHash` | Derived by the Host from the exact policy content. |

Commit rules:

- `effectiveFrom < effectiveUntil`; `verifiedAt` inside the range.
- Valid IANA timezone; every window start precedes its end.
- The source snapshot exists, is `VERIFIED`, matches provider/model, and its
  effective range covers the policy.
- `policyId` reuse with different content is rejected; the new policy must get
  a new id.

Test reference values (controlled test data, **not permanent DeepSeek rules**):

- off-peak: cache hit 3000, cache miss 150000, output 600000 units/1M.
- peak: cache hit 6000, cache miss 300000, output 1200000 units/1M.
- weeksdays 01:00–04:00 and 06:00–10:00 UTC; holidays excluded.

## Time handling

- All internal instants are UTC ISO timestamps.
- Local weekday/date/minutes come from `Intl.DateTimeFormat` with the policy
  timezone; no server-local timezone is used.
- Local civil time is converted to UTC by iterative offset correction, so
  normal IANA offsets and DST transitions are handled.
- Window starts are inclusive, ends exclusive (`04:00` is off-peak).
- A window with `start > end` crosses midnight; its early-morning tail belongs
  to the listed previous day (weekday, holiday and ownership checks included).
- Peaks are evaluated before discounts; a holiday date suppresses peak.
- Missing holiday calendar inside a peak window yields `UNKNOWN`, not a
  discount.
- `currentSegment` gives the exact segment boundaries; `nextOffPeak` returns the
  next provable off-peak instant within a 14-day horizon.

## Decision record

`CostDecision` fields: project, PlanVersion, Task, strategy, type, tier,
reason, policy id/hash, source snapshot id, next review time, decided time,
estimated cost, budget accounts, authorization reference, via and
idempotency key.

The key hashes `(type, strategy, tier, nextReviewAt, policyHash, reason, urgent)`
so repeated evaluation returns the same receipt. A DEFER decision creates or
reuses one Timer with the same dedupe key.

## Evaluator

| Strategy | Current tier | Result |
| --- | --- | --- |
| IMMEDIATE / urgent | peak or off-peak | `START_NOW` when a trusted or configured price exists; otherwise `WAIT_FOR_VERIFIED_PRICE` |
| DISCOUNT_PREFERRED | off-peak, verified | `START_NOW` |
| DISCOUNT_PREFERRED | peak / missing proof | `DEFER_UNTIL` unless an approved deadline is earlier than the next window; then `START_NOW` at the conservative price with `via=DEADLINE` |
| DISCOUNT_REQUIRED | off-peak, verified | `START_NOW` |
| DISCOUNT_REQUIRED | peak, verified | `DEFER_UNTIL` at the next off-peak start |
| DISCOUNT_REQUIRED | unverified, expired, missing holiday data or no provable window | `WAIT_FOR_VERIFIED_PRICE` |
| any | budget blocked by an account or the estimated cost exceeds available | `BLOCKED_BY_BUDGET` |
| any | approved role routing/model profile unavailable | `HUMAN_APPROVAL_REQUIRED` |

Urgent execution requires both a Task key in the approved Host urgent list and
an explicit `urgentAuthorizationReference`. A Task listed urgent without that
reference does not become immediate.

## Driver integration

Before a READY Task can create an Attempt, `TaskContinuationDriver.costGate`
evaluates it. A HOLD:

- creates no Attempt, Session, Worktree or Operation;
- records the decision and creates a Timer for `DEFER_UNTIL`;
- creates a durable Human Action Request for budget/price/authorization
  blocking;
- leaves the Task `READY` and moves to the next candidate.

A START creates the window's PricingSnapshot when a verified policy exists,
then uses the existing Worktree/Attempt/Session/Gateway path. A resumed
in-flight Task is not re-scheduled, so a window change never interrupts a
running Worker.

## Window close

- The driver does not start a new deferred high-cost Task outside a proven
  window.
- An already running Task is allowed to finish under its original
  authorization and budget. Remaining invocation prices are whatever the
  current approved snapshot says; the report records simulated actuals and does
  not claim all tokens were billed at the opening window rate.
- No forced Worker kill, no skipped Gate/Reviewer/Integration and no budget
  increase occurs at a boundary.

## Cost and report

The report reads the existing tables:

- `budget_ledger_entries` (SETTLE actuals, role/task/attempt/operation/model),
- `budget_reservations` (HELD/UNKNOWN separately),
- `budget_accounts`, `pricing_snapshots`,
- Task, Acceptance, Milestone, Incident, Evidence, Human Action and cost
  decision receipts.

Metrics:

- Cost per Accepted Deliverable = settled actual units / accepted Tasks.
- Rework Cost Ratio = settled costs for repair invocations / all settled costs.
  Repair invocations are identified from `AUTONOMY_REPAIR` Evidence, not from
  timestamps.
- Accepted Task Rate = accepted / submitted.
- Human Intervention Rate = resolved Human Actions / accepted Tasks.
- Recovery Success Rate = supplied recovery facts or UNKNOWN.
- Price-window utilization = discount starts / all starts.
- Delayed Tasks, currently waiting Tasks, next discount window, UNKNOWN
  operations and human requests are listed.

Status is `DEFINED` only when actual cost and accepted count exist without
unknown/unsettled usage; otherwise `PARTIAL`, `UNDEFINED` or `UNKNOWN`. Fake
model costs are always marked simulated.

## Fake / real boundary

- The model provider, ACP peer, Git Worktrees, Formal acceptance and prices are
  controlled test inputs.
- No real provider price was queried, no real bill was produced and no real
  saving is claimed.
- The price-window code is configurable and auditable, but a production
  deployment must re-verify provider prices, billing rules, holiday
  calendars and clock trust.
