# Phase03A-1B.1 failure matrix

The Integrator final report records exact test counts and source retention. This matrix distinguishes composite tests from inherited coverage.

| Boundary | Expected result | Evidence location |
| --- | --- | --- |
| All five Handoff types | Actual role-specific Application dispatch, same Task and Builder owner, one bounded repair | cross-role-closure.test.ts |
| Reviewer REQUEST_CHANGES | Direct original Gate refuses acceptance | cross-role-closure.test.ts |
| Old PASS with both ResultSets in Context | Provider target cannot be rebound; current outputs remain unreviewed | cross-role-closure.test.ts |
| Repeated completed invocation | No additional HTTP call/charge | cross-role-closure.test.ts |
| Reviewer write / PM plan approval | RolePermission refuses | cross-role-closure.test.ts |
| Atomic claim / PREPARED recovery | Continue only proven-unsent work; preserve same Operation | atomic recovery tests maintained by recovery owner |
| Possible send / lost response | UNKNOWN, no blind retry, held unknown budget | existing and new Operation/atomic recovery tests |
| Cancel / old Session response | Cancellation confirmation and task validity remain separate | existing Agent cancellation and new Handoff failure tests |
| Old PlanVersion / Context | New dispatch blocked; late evidence retains old owner | existing scope tests and new phase integration tests |
| 30/160/759 anomaly | Original Gate rejects, Incident retained, actual PM→Planner consultation | cross-role-thirty-files.test.ts maintained by Integrator |
| Deferred cost window | No request/fee until due, fresh authorization at resume, UNKNOWN not treated as deferred | existing deferral plus atomic recovery tests |

A passing composite chain does not imply an exhaustive Cartesian product of all five edges and every fault. Any unimplemented fault combination must remain disclosed in the final report; baseline tests must not be substituted for a new composite scenario without saying so.


## Executed five-edge matrix

`five-edge-failure-matrix.test.ts` executes35 cases: each of PM→Planner, Planner→Builder, Builder→Reviewer, Reviewer→PM and PM→Builder has before-submit failure/safe continuation, success, response-ACK loss/UNKNOWN, duplicate delivery, PREPARED cancellation, timeout, and approved-plan replacement rejection. Source and target Application invocations actually execute against independent Fake HTTP/ACP transport. No target acceptance or remote query is inferred from a transport ACK.

The7 atomic recovery/transport-bypass cases and independent model-result process crash additionally distinguish rollback, committed PREPARED safe continuation, pre-dispatch, possible remote receipt, terminal success lacking an Invocation receipt, Evidence-before-Gate, and generic transport bypass refusal. Result recovery does not repeat HTTP calls or ledger settlement. The current-route negative case rejects an old profile even when still enabled/Role-allowed. Final complete suite997/997, fail/skip/cancel0; baseline938 names and source hashes retained.
