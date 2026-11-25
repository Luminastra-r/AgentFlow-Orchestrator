# Phase 3B-1 domain reuse audit

Pre-implementation audit; classifications describe intended work, not delivery claims.

| Domain | Decision | Evidence and gap |
|---|---|---|
| Project | KEEP_EXISTING | Project stores name and repository path, not a final delivery contract. |
| PlanVersion | KEEP_EXISTING / MINIMAL_EXTENSION | Approved snapshot hash and active plan pointer bind the approved graph. Approval is a trusted internal command, not authenticated external human identity. A delivery contract needs explicit hash binding inside the approved snapshot; an unbound proposal is not approved. |
| Milestone | MINIMAL_EXTENSION | Existing plan snapshot and materialized Milestone bind task keys and criteria. Existing Core.acceptMilestone checks task status and digest but does not verify integration evidence; it cannot establish the new layered acceptance. |
| Task and DAG | KEEP_EXISTING | Snapshot validates task/requirement and milestone/task references and cycles. No new scheduling state machine. |
| Attempt and role invocation | KEEP_EXISTING | Existing execution generation/head and invocation references govern actual operations. Old executions stay historical. |
| Evidence | KEEP_EXISTING / MINIMAL_EXTENSION | Attempt-scoped records bind project, plan, task and hash; inspector verifies bytes. Criterion-specific links and project-wide integration evidence require explicit new binding. |
| Task acceptance | KEEP_EXISTING | ExecutionGate checks scope, artifact, test, reviewer, operation and cost conditions. Existing immutable acceptance records and gate results remain authoritative. |
| EventEngine | KEEP_EXISTING / MINIMAL_EXTENSION | Existing transactional domain event and receipt mechanism can carry additional facts; consumers and replay must be verified. |
| Security, budget, context | KEEP_EXISTING | Existing role permissions, security permits, ledger and ContextAssembler remain authorities. Skill method declarations do not grant capabilities. |
| Workspace | MINIMAL_EXTENSION | Local workspace identity exists; Git worktree isolation and preflight are not proven. Worktree is not an OS sandbox. |

Contract proposals must include their exact content hash in a requirement of the approved immutable PlanVersion before becoming effective. This binds approval to data without inventing a second approval engine; an existing approval without that binding is insufficient. Approval evidence is only as strong as the existing trusted command boundary. Layered acceptance records must bind plan and contract fingerprints, accepted Task IDs and evidence hashes; changes to referenced inputs invalidate current effectiveness, not history. Unrelated files should not invalidate a record. Integration needs actual deterministic checks and explicit integrated baseline. Missing proof remains incomplete or unknown.

Migration 001–009 remain untouched. Evaluate durable append-only receipts and existing events first; introduce 010 only if their integrity or query constraints cannot safely support new facts. Receipt-backed records are not a substitute for a verified schema, FK or concurrency analysis. No autonomous task dispatch, real DSH/LLM or automatic worktree operations in this phase.
