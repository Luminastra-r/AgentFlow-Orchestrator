# Configuration Drift

File-byte SHA-256 covers scanned Provider, Agent, model, plugin and extension configurations. Snapshot fingerprints also bind source ordering and a digest of explicitly supplied environment values. Policy digest covers component declarations, egress rules, roles and Gateway credential-mapping digest. Raw secrets are not stored.

Snapshots append; they never replace. Comparing all known files plus directory membership catches modified/deleted files and newly installed config/plugin manifests. Links, inaccessible files and exceeded bounds fail freshness closed. configure invalidates policy/credential changes; invalidate accepts explicit Provider/plugin/profile/Proxy/credential/policy/drift reasons. Heartbeat loss also invalidates. A historical assessment stores its invalidation identity, avoiding timestamp-equality races.

The next controlled admission detects file drift even without a heartbeat. Saving a changed scan publishes RUNTIME_INVENTORY_CHANGED and SECURITY_ASSESSMENT_EXPIRED. The durable pause consumer handles HIGH/CRITICAL invalidations conservatively. Reassessment and explicit task resume are separate: existing quiescence and external-effect guards remain in force.

Heartbeat currently accepts bounded trusted-host Proxy/Adapter/Session observations (maximum 60-second TTL), while credential expiry/revocation and UNKNOWN paid Operations retain the existing database checks. There is no new task polling scheduler. Automated file watching, Timer-driven probes, socket anomaly capture, severity-specific remediation and background rescan scheduling remain incomplete. Environment-only changes must be explicitly supplied in a rescan or invalidate call; they cannot be inferred from a running external process.
