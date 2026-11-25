# Acceptance staleness rules: current status

Historical Task Gate records remain immutable and tied to their original PlanVersion and artifact evidence. Coverage validation checks current approved plan, task head/generation, ResultSet and evidence integrity. A separate point-in-time snapshot observer rehashes files against authorized collector evidence and returns UNVERIFIED for mismatch. The observer does not lock a workspace or establish a current formal Integration Acceptance.

Formal dependency-scoped staleness propagation through Integration, Milestone and Project has not been implemented. Neither historical Gate success nor an OBSERVED snapshot is sufficient to mark the project VERIFIED. Unknown process or workspace state must remain unknown, rather than being assumed complete.
