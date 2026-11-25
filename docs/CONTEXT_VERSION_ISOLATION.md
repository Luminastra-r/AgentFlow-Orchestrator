# Context Version Isolation

Current source resolution requires an approved active PlanVersion with matching immutable approval hash and snapshot hash, an actual Task belonging to that plan/project, and an exact Attempt/generation when an execution head exists. ExecutionKernel.assertActive also checks the current run epoch and active head. A null Attempt cannot bypass an already existing execution head. Interrupted, failed and cancelled Attempts cannot authorize current assembly.

References with null plan/task/attempt are explicitly project-global material. More specific sources must exactly match the requested scope. Different projects, tasks, plans, attempts or generations cannot consume each other's references, including historical-mode requests. A wrong-scope lookup rejects before returning metadata or body.

Changing a mutable execution source invalidates its prior hash; publish a new immutable context reference. Plan v2 references and packages remain audit records after v3 activation. resolve(...,{historical:true}) permits inspection of original compatible-scope records while skipping current-plan admission only; it still checks ownership, expiry, revocation, evidence bytes and source hash. Historical data is never current execution permission. If a referenced mutable row has changed, the source is no longer reconstructible and returns invalid instead of fabricating its old body.

ContextAssembler validates persisted package hashes and exact current scope before use. New v3 tasks require new Plan Context; prior Evidence keeps its original attribution and cannot be relabeled to v3. Package reuse additionally binds role version and permission scope, so old summaries/caches cannot restore revoked permissions.

Integration tests cover project isolation, source-type/body forgery, stale Task hashes, expiry, null-Attempt bypass, wrong generation, v3 activation with v2 audit retention, and Evidence provenance/revocation. The source layer does not auto-approve plans, reuse acceptance, resend operations or initiate handoffs.
