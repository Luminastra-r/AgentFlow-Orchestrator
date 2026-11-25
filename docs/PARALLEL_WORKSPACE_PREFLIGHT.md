# Workspace preflight: partial implementation

Workspace isolation declarations describe a project, task, attempt, repository and expected file, output and cache scopes. Pairwise diagnostics conservatively reject or require coordination for overlaps, shared configuration, different baselines and unknown declarations. Git preflight checks path containment and links, repository common-directory identity, HEAD, branch, dirty state and worktree listings. It does not create, modify or delete worktrees, branches or stash. Checks are point-in-time and do not lock resources; Git worktrees do not provide an OS security sandbox.

The actual project is not a Git worktree, so its result is NOT_AVAILABLE. Temporary Git test repositories validate some rules only and are not evidence of real project worktree availability. Concurrent writers and integration acceptance remain future work.
