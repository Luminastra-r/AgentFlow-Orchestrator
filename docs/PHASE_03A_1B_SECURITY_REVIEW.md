# Phase 03A-1B independent security review

2026-11-06. Independent read-only code review by the Reviewer subagent. Functional files are owned by the implementers; this reviewer changes only this report. Findings were sent to the Integrator and relevant owners during development. This report is not a claim of real DSH, real model, OS isolation, or unattended deployment verification.

## Scope

Reviewed RoleInvocationService, HandoffDeliveryService, RoleExecutionEvidenceService, composition and Host verification changes, and their calls into the existing Gateway, Operation, Budget, Evidence and ExecutionGate. No second Task, Handoff, Operation or Budget state machine was found in these services. Evidence attribution receipts do not upgrade Agent self-report to verified artifacts/tests. The original Gate remains authoritative. Standard ACP is refused for role-context delivery unless the explicitly test-only protocol is negotiated.

## Findings during integration

| Priority | Finding | Required correction / verification |
| --- | --- | --- |
| P1 | Direct invocation of the same Handoff with another invocation UUID bypassed the delivery wrapper's deterministic UUID. | Bind Handoff ID to one Invocation inside the durable claim transaction; test direct calls with different UUIDs. |
| P1 | Cancelling while Session creation was awaiting its response recorded intent but did not stop subsequent prompt dispatch. | Recheck durable cancellation immediately before dispatch; preserve uncertain Session creation without assuming remote stop. |
| P1 | Invocation query matched ModelJournal by request UUID without checking the journal/Operation ownership. A UUID already used by another project's ordinary Gateway request could expose foreign operation metadata. | Check complete project/plan/task/attempt ownership for every queried association and reject existing unrelated journal identities. |
| P2 | Escalation max_requests was authorized but not durably consumed. | Count/claim approved role-version escalation slots transactionally, independent of caller invocation UUID. |
| P2 | Preflight failures before the claim were not persisted as auditable denials. | Persist sanitized reason codes for all safely attributable rejection paths, including route/capability/protocol failures. |
| P2 | Future deferrable direct invocations returned before persisting an identity, making get/cancel unavailable. | Persist a reference-only deferral intent without charging or sending, and recheck all current state at eventual start. |
| P2 | ACP dispatch may mutate Attempt/Task after the last Context validation. Packages referencing those facts can become stale before the actual prompt send. | Establish lifecycle state before package assembly or validate at the final Agent transport boundary after the service's own mutations. |
| P2 | One permanently invalid ready Handoff could throw at the front of pump repeatedly and starve subsequent valid deliveries. | Isolate deterministic rejection per ready item, persist handled/rejected facts and retain UNKNOWN rather than retrying external work. |

## Final read-only recheck

A second reviewer, who did not implement Invocation, Host assembly or the Evidence collector, re-read the integrated sources after the initial fixes. All eight original findings now have concrete corrections in the implementation:

| Original finding | Observed correction |
| --- | --- |
| Handoff duplicate Invocation UUID | The original claim transaction inserts/checks a unique command receipt keyed by Handoff ID before accepting the Invocation. |
| Cancellation while awaiting Session | `current` checks the durable cancellation receipt; it runs after Session creation and again at the final Agent transport send guard. |
| Foreign request/Operation query | Existing unrelated model request identities reject before claim; query checks the complete ModelCall, Session, dispatch and Operation ownership before returning associations. |
| Escalation quota | The claim transaction counts durable requested events per project and immutable Role Contract version, independent of caller UUID or authorization note. |
| Preflight denial audit | The public invoke wrapper records sanitized reason codes for safely attributable failures, including route/protocol checks. Invalid schemas and missing/foreign identities cannot create a falsely attributed event. |
| Deferred identity | A durable deferred receipt is available to get/cancel; changed payload rejects, no external Operation is created, and due execution rechecks current authorization and cancellation. |
| Context after own lifecycle mutation | Agent dispatch has a final transport send guard. Role fixtures prepare/bind/start the Session/Attempt before Package assembly. A stale Package now blocks sending rather than being silently reused. |
| Refused ready item starvation | Each valid ready item is isolated and a durable refusal receipt/event allows later work to proceed. UNKNOWN external Operations are retained, not reset. |

The new recovery/Handoff regression passed 13/13 with no failure or skip in `.test-data/phase03a1b/recovery-handoff-tests.log`. The five recovery cases use real process exit and file SQLite; the eight Handoff cases include an actual EventEngine/Application/ACP peer path. The Invocation tests additionally cover cancellation races, quota, deferred query/cancel, sanitized denial, query scope and Context receipt fields. The final repository regression and original-test retention evidence are owned by the Integrator's phase report.

Three additional observations were corrected and independently rechecked in source before the final regression:

| Observation | Final correction |
| --- | --- |
| A standard ACP graph could receive a Fake verified Host label without the Fake Context protocol | HostAssemblyVerifier now reports `adapter/role-context-protocol` unless the adapter exposes the negotiated `agentflow-fake-context-v1` protocol. The Host integration test removes the protocol and requires BLOCKED; controlled/real Agent scope also remains BLOCKED. |
| An unresolved Session with no external identity could be filtered into an empty HEALTHY result | The Session probe returns UNKNOWN for every non-closed Session without an external ID or without OPEN status before making remote probes. Local-only Session observations still cannot establish remote health. |
| Agent execution checked only context-read permission | Agent Builder current checks now require SUBMIT_TASK_RESULT and MODIFY_SOURCE_CODE for the actual authorized workspace root. The same checks run at the final send guard. A shrinking Role test removes write permission and confirms no Operation is dispatched. Other Agent role types explicitly return unsupported in this Fake Builder peer scope. |

No unresolved P1/P2 security defect was found in this final read-only check within the stated trusted local/Fake execution boundary. This is a source review conclusion, not an assertion of complete feature coverage or of protection against malicious same-process host code, arbitrary remote tools, or OS/network escape. Real tool-level enforcement and Agent execution remain unverified.

The overall phase remains **PARTIAL**: the complete Builder→Reviewer→PM execution chain on a single task is not implemented under the retained Attempt-role guard, and actual dispatch is not demonstrated for all five Handoff edges. A successful Fake Builder Task acceptance is not proof of full cross-role delivery, real DSH, real models or unattended deployment. The process tests prove conservative duplicate prevention, not automatic successful continuation from every crash window.

## Preserved safety boundaries

UNKNOWN operations and costs continue through the original reconciliation and budget holds. Invocation replay reads the durable claim instead of blindly sending again. Artifact paths and hashes are handled by the original authorized workspace collector. Evidence source labels retain their existing trust meanings. No automatic planning, next-task selection, project acceptance, Night Dev scheduler, real provider call or real DSH installation is added by these modules.
