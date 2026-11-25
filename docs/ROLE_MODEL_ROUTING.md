# Role model routing

The RoleContract model policy refers only to existing ModelProfile IDs and existing RoleRoute strategies. Project Manager and Builder use COST_FIRST defaults; Planner and Reviewer use QUALITY_FIRST defaults. No vendor/model family is hard coded. Actual project-specific route takes precedence over the global route, matching ModelRegistry.resolve.

RolePermissionService.authorizeModel/route only previews authorization. It checks the contract's policy against the existing route and intersects allowed profiles with caller constraints; ModelRegistry enforces approved fallback candidates, enabled profiles, required model capabilities, fallback confirmation and ordering. Caller constraints can narrow the persisted profile grant, never enlarge it. Backend capability checks reuse the AgentRegistry for Agent-backed roles.

Planning and review require one explicit allowed escalation reason: INITIAL_PLANNING, ARCHITECTURE_DECISION, MAJOR_REPLAN, COMPLEX_INCIDENT, MILESTONE_REVIEW or HUMAN_REQUEST. A routine event has no automatic invocation path. max_requests is a trigger-contract configuration, not an invocation counter; actual durable invocation accounting belongs to the execution phase.

The preview takes an existing budget account and explicit nonnegative estimated cost, verifies project/account scope and the actual BudgetService balance, including unknown-cost holds and limits. QUALITY_FIRST never bypasses Budget; COST_FIRST never authorizes an unapproved model. Preview creates no reservation and records no Usage. Actual Gateway invocation must reserve and consume the existing Permit normally. No real LLM or DSH request is performed in this phase.
