# Host Assembly and Lifecycle

The composition root constructs live application services. HostAssemblyVerifier inspects those objects and their actual reference relationships; a JSON component list cannot instantiate or verify a host. The verifier adds no Registry and stores no duplicate Provider or Plugin inventory.

Startup order is configuration/package/plugin inspection, bounded runtime snapshot, live host construction, consumer and Recovery hook registration, assembly verification, health initialization, security assessment, Contract approval, then paid Worker activation. A monitoring-only Worker can initialize/recover health while task admission remains blocked. No model request is used as a health probe.

MODEL_ONLY requires Core/SQLite/execution services, EventEngine/Worker/consumer registry, Gateway/ModelRegistry/Proxy, Evidence/Budget/Permit, configuration/package/plugin validation, process discovery, health monitor/worker, credential resolver, Security and guarded Launcher. Existing Agent/ACP/Session/Context interfaces are disclosed optional and cannot be used through this proof. AGENT_EXECUTION additionally requires actual AgentRegistry, Orchestrator, Adapter, ACP and current Context assembly port. Missing Context must remain missing, not a placeholder object.

Proof binds a fresh host instance and fingerprint. Restart reconstructs services and regenerates proof; persistent JSON from an old process is not a live host. Recovery observes existing UNKNOWN Operations and does not resend them. Shutdown stops workers and listeners before disposing owned transports. Shutdown does not assert remote Agent quiescence or erase unknown costs.

This verifies current application wiring in the declared scope. It does not verify real DSH assembly, arbitrary plugin behavior, remote Session health or OS network isolation. A same-process malicious trusted host can replace code; that is outside an object-reference verifier's security boundary.

Current Worker hosting is limited to one project root per database with unattended execution. Independent project roots on the same SQLite connection cannot each claim a distinct verified Worker engine; startup safely refuses rather than weakening that binding. Standalone CLI is a read-only reconstruction preview; actual execution uses the embedding application's live root launcher. Proxy credential mappings and frozen native source re-resolution participate in authorization freshness.
