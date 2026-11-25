# Fake Runtime Security Testing

Run `npm test`; targeted: `node --test dist/tests/integration/runtime-security.test.js` after build. Network is exclusively loopback Fake Provider/Proxy. The tests use existing Core, EventEngine, AttemptService, AgentOrchestrator, ModelGateway, Evidence and Budget implementations, not a parallel mock security decision engine.

Coverage includes JSON/JSONC/YAML discovery, audited source ordering, environment refs, invalid/missing/dynamic configs, unknown plugin/MCP/ACP/external commands, unauthorized root rejection, secret omission, hashes/new files, persistent inventory events, idempotent snapshots, append-only records, credentials, roles, assessment/health expiry, scoped exceptions, three modes, activation rollback audit, Attempt/Session/paid Operation admission, drift event consumption/pause/resume, and 006→007 migration with unchanged old checksums.

Actual Fake-runtime failure sequence: patched SDK requests through Proxy; missing usage leaves an UNKNOWN paid Operation and held budget; stop Proxy; the next SDK request fails without a new upstream call; configure unhealthy enforced security and recover Operations; restart Proxy; new SDK request is denied at the security gate, old UNKNOWN hold remains and no external request is repeated. A separate revoked-credential SDK test confirms zero upstream calls/Operations.

Windows/Linux previews cover both families, direct-provider policy errors, unknown destinations, conflicts, rollback and strict absence of an apply method. These test policy construction and business logic only. No real DSH, real model credential, public model endpoint, process-network enforcement or firewall command is used.

Baseline logs retain the initial sandbox-loopback failures and a subsequent transient failure. The untouched retry confirms 575/575. New/final logs and baseline name-retention comparison are under `.test-data/phase03a/`; the latest full TAP is `.test-data/latest-tests.tap`. Timing failures are not counted as passing results.
