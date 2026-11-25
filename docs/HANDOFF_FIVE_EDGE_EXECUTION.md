# Five-edge Handoff execution

Phase03A-1B.1 retains the existing five immutable Handoff Contracts and routes every approved delivery through HandoffDeliveryService → RoleInvocationService → the existing Gateway or Agent Adapter. Backend selection is configuration, not a role-name switch in the production router. The current explicitly negotiated Fake ACP execution protocol remains Builder-only; PM/Planner/Reviewer use configured ModelGateway profiles in the integration fixture.

| Edge | Required source / target boundary |
| --- | --- |
| PM→Planner | Current incident and explicit approved escalation reason; proposal cannot approve or activate a plan |
| Planner→Builder | Current approved Task; Builder owns its original Attempt and receives a fresh target-role Context |
| Builder→Reviewer | Original verified artifacts and test/diff Evidence; Reviewer gets read-only Context and its own model Operation role |
| Reviewer→PM | Original Review Report Evidence; suggestions remain distinct from deterministic Task Acceptance |
| PM→Builder | Current incident/review facts and approved repair scope; settled prior Builder effects and closed prior Session before one controlled repair |

Delivery can include `source_invocation_id`. The service validates its exact project/task/plan/attempt/generation and source Role Contract, then saves the reference-only `handoff-execution-link/<handoff-id>` receipt linking source and deterministic target Invocation. Target Operation, Context, budget and existing Handoff references remain their original fact sources. Caller delivery keys cannot create another target Invocation, and changing the source identity conflicts with the immutable link.

Query distinguishes nonzero dispatch count (send intent), original Operation acknowledgedAt, actual normalized Agent acceptance/start observations, completion claim and original Gate results. An HTTP response or terminal ACP prompt response is not promoted to a fabricated early TARGET_ACCEPTED fact. Reconciliation completion likewise does not imply the remote operation is known.

Creation and ready events use the existing Inbox/consumer causation. Consumers do no I/O. A transaction-external worker dispatches approved handoffs; it does not select a new business Task, activate a plan or establish project delivery acceptance. Full chain coverage and exact test counts are recorded in the phase report/failure matrix rather than inferred from these contracts alone.


The five-edge failure matrix executes 35 cases (five edges times seven boundaries): before-submit refusal and safe same-Operation continuation, success, actual transport response loss, duplicate delivery, prepared cancellation, protocol/HTTP timeout, and approved PlanVersion switch after confirmed Fake Session close/isolation. Every case has an actual source Invocation and verifies the target Operation actual Role; source association requires SUCCEEDED and an archived result receipt. These isolated failure tests use the original application services and independent Fake transports; the separate complete closure test verifies actual composeRuntimeHost wiring. They do not claim that injected test failures are production Host capabilities.
