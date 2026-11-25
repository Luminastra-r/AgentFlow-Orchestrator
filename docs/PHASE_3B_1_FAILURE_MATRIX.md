# Phase 3B-1 acceptance failure matrix: current evidence

| Case | Result and limit |
|---|---|
| Same Workspace, different owners, same SQLite DB | Independent processes compete; one acquires, one is denied. Fence is not yet wired into runtime. |
| Owner process exits | HELD persists; no time-based automatic release. This does not stop a surviving writer. |
| Old fence token | Reacquisition increments generation and old token is rejected. |
| Parent/child paths | Same-database simultaneous acquisitions are rejected. |
| Old 009 database | Explicit 010 upgrade is idempotent and preserves 001–009 checksums; default host remains at 009. |
| No current ResultSet/accepted evidence | Criterion coverage rejects. It is not a formal acceptance service. |
| Snapshot file changed | Point-in-time observer reports UNVERIFIED; no workspace locking is implied. |
| Same operation key | Existing experimental integration claim avoids same-key automatic replay; different keys remain unprotected by that checker. |
| Process tree unknown | No positive formal acceptance exists; no OS process-tree supervisor is implemented. |
| Fake ACP | One Task produces real JSON, collector evidence, actual check, review and original Gate acceptance. Multi-task Mini CLI remains incomplete. |

Lease recovery, workspace different databases, external writers, unconfirmed process descendants, crash between actual command and snapshot, fully atomic formal result/event and current acceptance propagation remain unverified or unimplemented.
