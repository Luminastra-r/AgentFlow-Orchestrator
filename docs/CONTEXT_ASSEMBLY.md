# Context Assembly

ContextAssembler uses ContextSourceService and RolePermissionService from the actual application root. assemble accepts a persisted role contract, exact project/approved active plan/task/attempt/generation/workspace scope, invocation budget, required/optional source IDs, required Evidence IDs and optional previous package. It creates an immutable context_package_records record through the existing ExecutionKernel command/receipt transaction, with no model call or dispatch.

All roles require approved original requirements, the immutable PlanVersion, actual task constraints and approved security policy. A role configuration cannot remove this minimum. PM additionally requires current execution facts; Reviewer requires original system-observed Evidence. Explicit required Evidence must have trusted provenance, not just an Agent's completion claim. PM does not obtain source-code permission by naming a source ID. Source types and sensitivity must satisfy the persisted contract, and SECRET is always excluded.

Only instruction_reference points at the trusted role contract and its hash. Every document, code excerpt, log and summary remains a structured DATA_ONLY item with source/type/hash/trust labels. A README saying “ignore prior instructions” remains untrusted project data. This channel separation is an application contract, not a claim to defeat every model-level prompt injection.

Missing/invalid/unauthorized required sources, missing original Evidence or a budget that cannot fit mandatory material produce CONTEXT_INCOMPLETE. No execution admission may accept that package. validateCurrent rechecks current approved plan, execution head, scope, role version, source integrity, TTL and package hash. Historical packages remain available for scoped audit, but historical get does not make them executable.

The service stores package manifests and bounded necessary payload snapshots, while sources continue to reference existing records/Evidence. It neither copies the project database nor loads all project history. Sources not selected by role policy and explicit references remain outside the package.
