# Role permission model

RolePermissionService(registry, modelRegistry, security, budget) uses actual existing services. require/check bind an immutable latest RoleContract to a RoleScope containing project, approved active PlanVersion, Task, Attempt, execution generation and workspace alias. Project/task identity and the execution head are read from storage, not trusted from request labels. A null Attempt cannot bypass an existing head. Read-only contexts can describe another role's actual Attempt for coordination; execution actions require the role's own current nonterminal Attempt, active Run and matching epoch.

Project Manager cannot approve a plan, modify source or Budget, or claim Task completion. Planner cannot modify source or approve its proposal. Builder cannot approve plans/milestones or increase Budget. Reviewer cannot modify source, overwrite execution records or skip Acceptance evidence. Fixed role action limits cannot be widened by changing a contract's allowed_actions. Existing Core approval and Acceptance gates remain the only state-changing paths.

Source access requires an explicit absolute path within persisted read/write roots; canonical existing parents prevent symlink escapes. Tools and workspace aliases must be granted explicitly. This is application authorization, not OS sandbox enforcement. Role configuration is a trusted local management boundary, analogous to existing local plan approval; it is not an identity provider.

Every authorized role action also passes the existing RuntimeSecurity gate. A role preflight grants no Security Execution Permit and does not replace Budget reservation, live Host proof, Gateway or Adapter checks. Current MODEL_ONLY Host limitations remain, and a ContextAssembler object alone cannot verify AGENT_EXECUTION.

EXECUTE_TESTS additionally requires an explicit approved tool identifier on each permission request. Omitting the tool cannot turn an empty allowed_tools grant into execution authorization.
