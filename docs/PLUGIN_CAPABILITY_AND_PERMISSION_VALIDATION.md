# Plugin capability and permission validation

`PluginPermissionValidator.validate(PluginValidationInput)` performs synchronous, bounded, data-only validation. It returns the existing `Finding` objects for the common Assessment pipeline, plus `schema_status`, detailed `capabilities`, `verification_status`, `fingerprint` and the fixed scope `STATIC_DECLARATION_CONSISTENCY`. It does not create a Registry, persist assessments, issue Permits or authorize execution.

The caller supplies one existing PluginObservation, the effective configuration for that plugin, an explicit JSON Schema with source/evidence, independently sourced capability declarations, effective capability evidence, the current ComponentRegistration and SecurityPolicy, actual ModelRegistry profiles/routes, credential mapping metadata, Gateway allowlist, same-snapshot Inventory identity, resolution fingerprint, dependency resolution evidence and any authorized process observations. These are adapters over existing services; they are not replacement registries. Composition Root must derive them from its actual objects and authorized resources, rather than treating CLI JSON or a plugin assertion as trusted runtime evidence.

## Schema evidence

Ajv 8.20.0 validates supported strict JSON Schema without coercion, default insertion or additional-property removal. Missing schemas remain `UNKNOWN`. Invalid schemas or configurations produce `PLUGIN_SCHEMA_INVALID`; external references remain `UNKNOWN` and are never fetched. Local fragment references work through Ajv. A bounded precheck rejects functions, accessors, prototypes, cycles and excessive JSON size/depth before validation. Raw Ajv errors and configuration values are omitted from findings.

The pinned DSH `llm-pi-ai` schema is executable TypeScript using Schemastery. This module does not import or evaluate it. A verified data-only schema resource or trusted host-exported schema is necessary; names or executable declarations cannot establish schema coverage. AgentFlow capability evidence must be labeled as such when it is not a native DSH manifest format.

## Capability scopes

| Type | Explicit scope and consistency checks |
| --- | --- |
| MODEL_ACCESS | Provider, profile, role and mandatory Gateway requirement; actual enabled ModelProfile, scoped RoleRoute/fallback, credential mapping/version/TTL/revocation and Gateway profile allowlist |
| EXTERNAL_PROVIDER_ACCESS | Same model checks; this declaration never authorizes direct Provider bypass |
| NETWORK_ACCESS | Exact host, port, protocol; registered network declaration and verified ALLOW coverage for component, project and every current role; any applicable DENY or REQUIRE_REVIEW takes precedence |
| FILESYSTEM_READ / FILESYSTEM_WRITE | Separate absolute directory roots and boundary-aware containment against registered roots; traversal/sibling-prefix escapes rejected |
| PROCESS_EXECUTION | Exact executable, registered Adapter, explicit NONE/EXACT/PREFIX argument policy with digest only, and explicit child-process permission |
| ENVIRONMENT_ACCESS | Explicit variable names against registered `env:NAME` entries; variable values are never read |
| MCP_ACCESS | Explicit server IDs against registered `mcp:ID` entries and calls_agents flag |
| ACP_ACCESS | Explicit agent IDs against registered `acp:ID` entries and calls_agents flag |

Each result capability includes `type`, `declared_scope`, `effective_scope`, `source`, `verification_status` and `evidence_reference`. Source and reference metadata are hashed in the returned report. Process argument values and command lines are never accepted as scope values; only their constraint digest is used. Filesystem containment is lexical static evidence, not symlink or OS access enforcement; authorized resource resolution and Host proof remain necessary.

Independent declarations must agree, irrespective of list ordering. They cannot silently grant the union of conflicting permissions. Effective capability scopes must be covered by declarations; unknown types, dynamic declarations, absent effective evidence, and omitted declarations for a registered capability remain unknown. Explicit `capabilities: []` with source/evidence and explicit effective `[]` is a scoped assertion of no capabilities, not a general trust exemption.

The validator checks manifest/entry hashes, existing observed-file status, resolved dependencies and component-to-Inventory binding. Supplied process observations must belong to the same runtime profile and have observed identity; undeclared executables/children conflict. Missing identity remains unknown. Process observations omit command lines, and do not prove argument, filesystem or network restrictions. Effective capabilities must come from explicit configuration or trusted observation evidence; they are not inferred by scanning arbitrary JavaScript.

## Gate and evidence semantics

`VERIFIED`, `PARTIALLY_VERIFIED`, `CONFLICT` and `UNKNOWN` describe static declaration consistency only. This implementation conservatively returns `UNKNOWN` when any required evidence is missing, and `CONFLICT` when a contradiction exists; it does not emit PARTIALLY_VERIFIED to convert missing mandatory evidence into a pass. Schema status is separately `VERIFIED`, `INVALID` or `UNKNOWN`. A verified schema cannot offset unknown permissions or provider inconsistency. The coordinator maps these results into the frozen mandatory RequirementReports and common Assessment, binding them to inventory, resolution, policy, actual routing/credential versions and Host Instance.

Findings reuse the public Finding schema and include the required plugin categories: schema unknown, permission conflict/unknown, provider mismatch, undeclared network/process, unverified entry, unresolved dependency. Descriptions are fixed text; values, credentials, environment content, raw config and validator errors are not copied into descriptions. Fingerprints bind current inputs without serializing those values into the result. No actual model call, plugin code execution, OS scan, firewall mutation or runtime sandbox proof occurs here.

## Validation

`tests/integration/plugin-permissions.test.ts` exercises strict valid/invalid/missing schemas, local/external references, non-execution of accessors/functions/cycles, missing/dynamic/unsupported/conflicting declarations, network dimensions and allowlists, read/write root escapes on POSIX and Windows, process/argument/Adapter scope, environment/MCP/ACP names, Provider/Profile/Role/Credential/Gateway divergence and direct bypass, stale Inventory identity/dependencies, observed process discrepancies, input fingerprint changes and secret omission. All fixtures are local and make zero model requests.


Composition-root boundary: only the explicitly modeled `config.capabilities` field currently has a trusted effective-permission mapping. Extra arbitrary plugin business fields produce PLUGIN_EFFECTIVE_CONFIGURATION_SEMANTICS_UNKNOWN even if a permissive JSON Schema accepts them. Duplicate active same-name plugin entries are BLOCKED until per-entry identity mapping is supported. Disabled entries and groups cannot shadow active leaves. Model capability evidence is derived from actual Proxy credential bindings, with exact project/role/profile/provider/model coverage and the actual credential-mapping fingerprint; policy Hash alone is insufficient. Static capability consistency does not prove plugin code obeys those declarations.
