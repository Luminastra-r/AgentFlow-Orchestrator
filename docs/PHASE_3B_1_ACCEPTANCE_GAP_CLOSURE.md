# Phase 3B-1 acceptance gap closure plan

Status: work in progress. Existing Task Gate, PlanVersion approval, execution store, evidence, EventEngine and host remain authoritative. Existing integration observations are not formal acceptance.

1. Establish a scoped, durable workspace fence before managed execution; unknown or expired owners cannot be assumed quiescent. Test independent-process contention and fencing. Owner: workspace agent, isolated files; migration and shared wiring owned by integrator.
2. Bind a test-only integrated baseline to current approved contract, accepted task/result set identities, artifact bytes and deterministic observations. Formal acceptance must independently revalidate required coverage and currentness, not trust caller PASS. Owner: acceptance agent; shared persistence and host integration by integrator.
3. Build explicit Fake Worker → Gate → baseline → layered acceptance scenarios, including failure and staleness. Owner: vertical-test agent; no database success injection.
4. Integrate via the existing host/security and EventEngine and review independently. Real OS isolation and human identity remain unverified. No cross-task scheduler.

Existing command receipts are immutable and permit idempotent historical facts; they do not support an expiring, fenced workspace lease or indexed, independently queryable acceptance relationships. Evaluate a minimal Migration 010 only after confirming transaction and FK needs. Preserve migrations 001–009 and all baseline tests. Required checks: concurrent processes, crash/UNKNOWN, approval and plan isolation, evidence tampering, actual deterministic checks, process quiescence, layered rejection and Fake-scope success. No positive decision if any required proof is missing.
