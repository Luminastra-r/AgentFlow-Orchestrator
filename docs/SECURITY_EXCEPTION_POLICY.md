# Security Exception Policy

Only the trusted administration surface may call grantException. Each grant references a specific finding and project, owner, reason, runtime-profile scope and expiry within 24 hours. Empty scope/reason, other-profile findings, expired/permanent exceptions and CRITICAL findings are rejected. Grants and invalidations are immutable audited records with SECURITY_EXCEPTION_GRANTED and SECURITY_ASSESSMENT_EXPIRED events. There is no global wildcard grant.

A grant does not mutate an old assessment or permit work immediately. Reassessment is required. An accepted noncritical grant produces EXEMPTED findings and WARNING; STRICT still blocks WARNING. Admission rechecks expiration. Acknowledgment alone never waives a finding. Resolved and reopened findings preserve review history.

This is a local trusted-host authority model. No identity provider, signed human approvals or general RBAC is introduced; operators must not expose the administration CLI/API to an Agent. Future deployment must bind operator identity and approval Evidence to the existing permission model. Application exceptions never claim OS isolation or authorize CRITICAL direct-provider exposure.
