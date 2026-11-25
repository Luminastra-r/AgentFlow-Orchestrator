# Skills workflow policy: partial implementation

SkillWorkflowPolicy validates an exact host-resolved policy, current RolePermission and Context, approved actions and tools, approval callback, local content SHA-256, and `disable-model-invocation` metadata. Missing local skill returns MISSING. Approval and policy resolvers default to deny; the host must supply trusted, project-bound implementations. The helper neither installs nor executes a skill, nor has it been wired into the runtime host. Source and version are recorded metadata, not independently verified provenance. The pinned FeatherHunter source was not accessible during the agent audit; its individual skills and invocation rules have not been verified.

Tests exercise the real RolePermissionService and ContextAssembler including attempted Reviewer write access, policy substitution and revoked context evidence. These tests do not establish real DSH execution or durable project-level policy approval.
