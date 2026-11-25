# Agent Handoff Contract

HandoffService validates and persists immutable VALIDATED contracts through the existing Kernel and receipts. It does not call a model, create/resume a Session, send a package, acknowledge delivery, retry UNKNOWN work, or approve any PlanVersion or task. Those execution responsibilities belong to Phase3A-1B.

The only supported role edges are PM→Planner, Planner→Builder, Builder→Reviewer, Reviewer→PM, and PM→Builder. Each uses current persisted source/target role contracts, the exact project/task/plan/attempt/generation, and a complete current package for the target role. Deadline must be in the future and within package validity. Target permission_scope is checked against the actual role grant; handoff cannot enlarge permissions. Approved task expected outputs and required checks must remain present in the contract.

| Edge | Minimum contract evidence and authorization |
| --- | --- |
| PM→Planner | REQUEST_ESCALATION, explicit allowed escalation_reason, original system-observed incident in target package, mandatory requirements/plan/task/security |
| Planner→Builder | PROPOSE_PLAN, current approved task package, target SUBMIT_TASK_RESULT permission; proposal itself never implies approval |
| Builder→Reviewer | SUBMIT_TASK_RESULT for current own Attempt, target REVIEW_MILESTONE, nonempty verified original artifact Evidence with exact ownership |
| Reviewer→PM | REVIEW_MILESTONE authorization and nonempty verified original review artifact; natural language cannot complete the task |
| PM→Builder | REQUEST_REPLAN authorization for routine coordination, current incident and approved task package, target SUBMIT_TASK_RESULT; no plan mutation |

Required artifacts must occur in the target package with trusted provenance, be VERIFIED in the original Evidence table and match project/plan/task/attempt; source resolution checks their current integrity. Budget_scope references the existing account, validates project/task/plan/attempt/role/model scope as applicable and current available/blocked balance plus the target role cost ceiling. This is a budget preflight, not a reservation or paid execution permit.

handoff_id and idempotency_key are bound to the complete payload hash. Same identity/content returns the existing record even with a different command receipt key; changed content rejects. SQLite uniqueness and the existing transaction preserve concurrent identity consistency. get is a project-scoped historical audit read; reading an old VALIDATED record does not grant current delivery or execution authority.
