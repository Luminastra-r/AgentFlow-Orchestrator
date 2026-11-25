# Phase 03A-1B.1 security review

2026-11-07, source review during integration. Reviewer A implemented Invocation and authorization code, so this is explicitly a peer-file review of the Integrator/Evidence/Recovery owners' changes, not a claim of independent review of A's own implementation. A later independent reviewer should cover the complete final graph and tests.

## Reviewed boundaries

The review inspected role-attribution, Operation preparation, Gateway prepared sending, original Budget and Permit paths, ResultSet selection and review parsing, original ExecutionGate integration, Agent Session prepared recovery and Handoff own-reservation credit. It did not install DSH, call real models or evaluate OS isolation.

## Confirmed controls

| Boundary | Observed control |
| --- | --- |
| Attempt ownership | Actual Role operations use immutable executionRoleId/roleContractId/invocationId; Builder Attempt ownership remains unchanged. Legacy calls still require owner equality. |
| Reusing authorization | Gateway requires invocation_id=request_id and the actual granted backend/profile; Operation preparation permits only one Operation per invocation. Immutable request hashes and original identity triggers protect association changes. |
| Costs and Permit | ROLE budget selection and new ledger audit role use Operation attribution. Permit compares ModelJournal role and uses actual Role for security/destination checks. UNKNOWN costs remain held. |
| Prepared recovery | Only PREPARED, zero dispatch count and no dispatch start can resume. DISPATCHING/UNKNOWN cannot be automatically resubmitted. Original dispatch fencing and Permit consumption remain authoritative. |
| Handoff held-budget credit | Own credit checks matching Attempt, target Role, invocation claim/Handoff, live HELD reservation, account membership and PREPARED/DISPATCHING status. It credits only that existing hold and does not waive other unknown cost, overspend or reservation overrun. No new ledger is introduced. |
| Result selection | Current ResultSet references specific verified Artifact/Manifest/Test records; history is retained. Gate applies original contract/output/check/unknown-cost conditions to the explicitly selected revision. |

## Findings sent to owners

1. **P1/P2 — Generic review text can be rebound to an ambiguous ResultSet.** At review time, Provider JSON contained only verdict/findings. `review()` accepted a caller-selected ResultSet if the immutable Reviewer Package included it, and the Gate repeated that inclusion check. A Package containing both an old and current ResultSet could therefore allow the same generic old PASS response to be associated with either. Required correction: bind the actual Provider response to exact result_set_id and snapshot_digest, or enforce a single immutable trusted review target per invocation. Add a two-ResultSet Context test that cannot rebind an old PASS to new repair outputs. This finding is open until the final source/test revision is rechecked.

2. **P2 — Prepared low-level send APIs depend on optional final Role guards.** `Gateway.sendPrepared` repeats grant metadata/request-hash checks, but complete Context/source currentness, cancellation intent and Handoff current checks are supplied through optional credential_guard. Agent prepared send similarly takes an optional beforeSend callback. A direct call omitting those callbacks can send a prepared invocation after Context expiration/source changes or a cancellation intent, while current Permit checks still pass. Required correction: make a trusted registered guard mandatory for invocation-bound low-level sending, or repeat the full required currentness checks internally. Legacy non-invocation call behavior can remain compatible. This finding is open until final source/test verification.

The owners were notified with concrete affected methods and corrective test scenarios. These are review findings, not fabricated external execution outcomes. Final phase PASS requires closure or a clearly justified boundary analysis; a passing happy-path chain alone does not close them.

## Evidence and limits

New authorization/safety tests exercised actual local Fake HTTP calls, three distinct actual roles on one Builder Attempt, role-labelled Ledger/ModelJournal/Permit records, unknown Reviewer holds, denial of forged or reused grants, role-version/context invalidation and unchanged legacy owner restrictions. The phase report owns final test counts and retained-baseline evidence.

Task Completion, Milestone Completion and Project Delivery remain separate. No claimed review, Session resume, transport ACK or Fake Host verification is treated as proof of real model/DSH execution, remote exactly-once, OS confinement or autonomous project delivery.

## Independent Reviewer D — Stage C

Reviewer D performed read-only source review and did not implement Invocation, role attribution, Session recovery, ResultSet or Gate functionality. This section records the independent review during integration; final test totals belong to the phase report.

Source-confirmed controls:

- Atomic Invocation preparation commits its claim, dispatch-intent association, Operation and ModelJournal/Budget or AgentDispatch in one existing SQLite transaction. A transaction rollback cannot leave a claimed Invocation without its required prepared execution association.
- The Handoff-to-Invocation binding and role-version escalation count share that transaction. Replaying the same command does not consume another quota slot; a changed identity cannot reuse the Handoff binding.
- Operation preparation permits one external Operation per Invocation. The original immutable-operation trigger protects the added role attribution fields through its unchanged mutation whitelist; no changes to migrations 001–009 are needed.
- ATOMIC cancellation distinguishes never-sent PREPARED work from DISPATCHING/UNKNOWN work. Only the former uses original cancelPrepared release semantics; uncertain paid work retains its budget hold.
- Provider review JSON now identifies exact result_set_id and snapshot_digest. The parser and Gate independently compare those values with the selected current ResultSet and actual Provider evidence. A unique review-target receipt prevents rebinding an invocation's review to another set.
- Invocation-bound lower-level sending now checks an internal WeakMap capability bound to both Invocation and Operation. A plain no-op callback cannot satisfy that check. The factory remains a trusted control-plane API and is not a Worker tool; this is not isolation against malicious trusted code in the same process.

Additional integration findings sent to the Integrator:

1. A successful Operation followed by a crash before the Invocation result receipt is written must not remain permanently unrepairable. Replaying an ATOMIC Invocation previously returned its terminal Operation without reconstructing the missing receipt, while causal Handoff continuation requires that receipt. Recovery should reconstruct only facts already durably observed; missing Provider response content must remain unknown/manual rather than be fabricated or resubmitted.
2. The final Agent transport must enforce the bound send capability itself. Checking only sendPrepared leaves a possible call through the exposed original OperationService.dispatch path; the Agent bridge must refuse an invocation-bound prompt when its registered guard is absent or mismatched.
3. Recovery must revalidate the current approved model routing as well as the prepared immutable request and enabled profile. A replaced route must not silently authorize a formerly selected model merely because its profile still exists.

### Final D recheck — findings closed in reviewed source

D re-read the final implementations and corrective test assertions after the owners integrated fixes. The original peer-file findings and D integration findings above are now **CLOSED within the declared Fake application/control-plane scope**:

| Finding | Final correction | Corrective evidence inspected |
| --- | --- | --- |
| Generic old PASS can target another ResultSet | Provider JSON must name exact ResultSet and snapshot hash; parser and Gate compare both; one immutable review-target receipt binds each Reviewer Invocation. | Exact-target and ambiguous/two-ResultSet negative tests. |
| Missing/no-op final guard | Both prepared backends require a WeakMap-issued capability bound to the exact Invocation and Operation, rather than accepting any callback. | Backend no-guard/no-op/wrong-binding negative assertions. |
| Generic Agent Operation dispatch bypass | AgentOrchestrator.transport itself now requires the registered bound capability before submitTask for invocation-bound operations. | atomic-invocation-recovery.test.ts: generic Agent Operation dispatch cannot bypass the invocation transport send authority; exact original payload is used. |
| Successful model Operation without Invocation receipt after crash | Gateway persists correlated ROLE_MODEL_RESPONSE before it can return operation success. recoverResult reconstructs the receipt from validated durable evidence, and resumePending includes successful operations lacking receipts. Absent evidence creates RESULT_UNKNOWN rather than another send. | model-result-recovery.test.ts: independent child-process crash after operation success, then receipt recovery with unchanged HTTP call count, budget spent and ledger length. |
| Prepared route removed before recovery | current() resolves current approved routing and compares it with the frozen prepared profile, including the transport-time guard call. | model-result-boundaries.test.ts: an enabled old profile still allowed by the Role cannot send after removal from current routing. |
| Historical quiescence reused for repaired output | Each ResultSet carries its current Builder dispatch/operation/session closure evidence. Gate uses currentQuiescent for ResultSet execution instead of historical quiescence from another revision. | Source inspection of CrossRoleResultSets.create, resolveResultSet and ExecutionGate. |

No additional actionable security finding remains from D's reviewed paths. This is an independent source and corrective-assertion review; the Integrator owns actual full regression results, retained baseline checks and final stage status. It does not extend verification to real DSH, real model accounts, OS containment or malicious trusted same-process code.
