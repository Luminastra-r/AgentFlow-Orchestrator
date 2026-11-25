# 0020 — Trusted Price Windows and Cost-Aware Task Scheduling

Status: Accepted for Phase 3B-4, Controlled Fake Scope

## Context

Phase 3B-3 proved long-running coordination, bounded repair, Safe Drain and
cross-process recovery. The project still starts work immediately and has no
notion of a trusted, time-varying model price. The next product goal is
Cost per Accepted Deliverable, not token count.

Constraints remain:

- one Project control plane, PlanVersion authority, EventEngine, Budget Ledger,
  Evidence store and formal acceptance;
- no second pricing registry or cost ledger;
- no real DSH or paid model provider in this phase;
- unapproved paid work must never start.

## Decision

1. **A Price Window Policy is trusted Host configuration, not LLM output.**
   The policy binds provider, model, a verified source PricingSnapshot,
   source reference, verification time, effective range, IANA timezone,
   peak/discount windows, holiday calendar reference and dates, currency,
   integer per-million-token rates and verification status. Its content hash is
   derived by the Host. A policy id is immutable; a changed policy requires a
   new id.

2. **Rates are integer units per 1,000,000 tokens.**
   A decimal USD/1M rate such as 0.150 is represented as 150000 when
   `unitsPerCurrency` is 1,000,000. This lets the existing integer
   `PricingSnapshot` and `priceUsage` arithmetic express the published rates
   without a new money type.

3. **Window segments are materialized as ordinary PricingSnapshots.**
   The current segment's approved peak or off-peak rates become a normal
   `PricingSnapshot` whose `pricingProfileId` is inherited from the verified
   source snapshot. The existing Model Gateway, BudgetService and Ledger remain
   the only billing path. No second fee ledger exists.

4. **The evaluator returns one of five scheduling decisions**:
   `START_NOW`, `DEFER_UNTIL`, `WAIT_FOR_VERIFIED_PRICE`,
   `BLOCKED_BY_BUDGET`, `HUMAN_APPROVAL_REQUIRED`. Each decision is a durable
   command receipt with the policy hash, price snapshot, tier, reason, next
   review time and budget accounts. It is a scheduling decision, not a new
   Task state.

5. **Task policy is approved plan data.** `TaskSpec.costPolicy` is
   IMMEDIATE, DISCOUNT_PREFERRED or DISCOUNT_REQUIRED; an optional approved
   deadline bounds DISCOUNT_PREFERRED waiting. Urgent execution is enabled only
   by an explicit Host authorization reference, never by the PM or a model.

6. **The existing EventEngine Timer only wakes.** A DEFER decision creates a
   `scheduled_wakeup` timer for the next provable discount window. On wake the
   driver re-checks plan activity, Dependencies, role routing, budget, price
   freshness, alias/fence availability and the Task's own configuration before
   creating an Attempt. No heartbeat loop and no LLM consultation exist.

7. **A deferred Task has no side effects.** It creates no Attempt, Session,
   Worktree, Writer fence or paid Operation. A running Task is never forcibly
   cancelled when a window closes; its remaining authorized invocations may
   cost more and are recorded conservatively.

8. **Unproven price never becomes a discount.** If the source snapshot is
   unverified/expired, the policy is outside its effective range, the holiday
   calendar is missing inside a peak window, or the next window cannot be
   proven, DISCOUNT_REQUIRED waits and DISCOUNT_PREFERRED waits unless an
   approved deadline forces execution at the conservative price. The evaluator
   never edits model routing or budget.

9. **Cost reporting is a projection over existing facts.** Actual cost comes
   only from settled Ledger entries; UNKNOWN reservations are reported
   separately and never treated as zero. Rework cost is attributed by the
   repair invocation ids recorded in `AUTONOMY_REPAIR` Evidence, so it does not
   depend on clock precision. A report is `PARTIAL`/`UNKNOWN` when usage is
   unsettled, never a fabricated number.

## Consequences

- No migration was added. Policies, decisions and reports reuse command
  receipts, PricingSnapshot, Evidence and the existing Ledger.
- `PricingSnapshot` remains the only price store; the policy is its trusted,
  versioned source and the window derivations are normal snapshots.
- Real DSH, real provider bills, production OS isolation, authenticated human
  identity and Night Dev deployment remain out of scope.
