# Runtime Security Assessment

`RuntimeSecurity` persists project/profile/snapshot/policy-bound assessments with immutable findings, assessment/expiry times, invalidation identity, exception IDs and explicit scope. Health has a short independent TTL. States are PASS, WARNING, BLOCKED, UNKNOWN and computed EXPIRED. Stored history never rewrites an old result to erase the assessment decision at the time.

CRITICAL direct routes or invalid credentials produce BLOCKED. Unconfirmed discovery, health or component facts produce UNKNOWN. Active noncritical waivers produce WARNING. PASS means only that the known assets in the declared application scope satisfy the policy. REAL_RUNTIME always receives RUNTIME_COMPLETENESS_UNPROVEN and cannot pass this implementation. OS enforcement is always NOT_VERIFIED.

Findings include severity, category, affected component/destination, immutable inventory evidence reference, description, remediation and status. Assessments emit creation/resolution events. `acknowledgeFinding` appends a human review record; acknowledging never grants execution. A later assessment that no longer observes a finding appends FIXED evidence. A previously fixed issue appearing again is REOPENED. Existing history remains intact.

All writes use short SQLite BEGIN IMMEDIATE transactions. Inventory, assessment, exception and invalidation facts and existing DomainEvent/Outbox records commit together. Migration 007 stores append-only security audit records and one current binding per project; it does not duplicate business Project, AgentProfile, ModelProfile, Budget or Operation entities. Inventory references are evidence for pre-Attempt decisions; the existing EvidenceService requires an Attempt, so no synthetic Attempt is manufactured merely to save a project assessment. This is an explicit architectural compromise.

Host API and CLI are trusted administration surfaces, not an authentication or RBAC service. Owner names and VERIFIED declarations must come from the authorized operator. A malicious host with database access is outside this control-plane boundary.
