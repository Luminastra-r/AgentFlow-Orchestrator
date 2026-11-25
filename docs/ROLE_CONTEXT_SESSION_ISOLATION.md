# Role Context and Session isolation

Every target role receives its own immutable Context Package assembled by the existing ContextAssembler. Builder prompts and Session conversations are not inherited by model-backed Reviewer/PM/Planner roles. Reviewer packages reference original approved task/plan constraints and trusted original Artifact/Test/Review evidence; source hashes and permission grants are rechecked rather than copied into a new context store.

MODEL_GATEWAY serializes trusted role instructions and approved task constraints into system messages and DATA_ONLY project/evidence references into user JSON. A model response is archived as PROVIDER_CONFIRMATION ROLE_MODEL_RESPONSE, meaning the Provider returned those bytes, not that its conclusions are true. A separate evidence/acceptance service must validate the review references and original deterministic gate conditions.

AGENT_ADAPTER remains limited to the explicitly negotiated agentflow-fake-context-v1 Builder peer. Session and Attempt preparation precedes Context assembly so lifecycle state does not immediately invalidate included Task/Attempt hashes. A new repair Session must belong to the same Builder/profile/project/workspace and can be prepared only after prior external work is settled and the old Session is closed. The Attempt owner is unchanged.

Both admission and the final transport guard validate latest Role version, active approved PlanVersion, current execution generation, exact Package/source hashes, expiry, workspace and persisted action permissions. A stale package is rejected even when its Handoff was previously VALIDATED. Model invocation cannot acquire Agent file/tool capabilities by referencing the Builder Attempt. Unknown Session identity and unsupported recovery remain UNKNOWN or blocked; Session resume does not prove prompt replay, remote task query or billing reconciliation.

No real DSH, model API or OS sandbox is exercised. Fake protocol preservation is a simulator contract, not a guarantee of model-level instruction immunity or real platform tool enforcement.
