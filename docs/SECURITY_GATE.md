# Security Gate

Runtime modes: OBSERVE allows risk-bearing requests for development; ENFORCE requires PASS or scoped WARNING; STRICT requires PASS. Unbound legacy projects retain OBSERVE compatibility. Production/unattended hosts MUST configure an ENFORCE/STRICT binding before admission; this phase does not build an unattended launcher that can certify that deployment step.

The gate backs existing SQLite repository writes: ACTIVE Run (project start), active PlanVersion pointer, Task READY, Attempt CREATED, Session CREATING/RESUMING, paid Operation PREPARED/DISPATCHING and Agent dispatch. Core instances inside EventEngine and transaction-scoped kernels use the same backstop. Unknown assessment/expiry/profile, role mismatch, stale health, changed files, policy or credentials block before business state or reservations commit. Idempotent command receipts still govern successful replays. Existing identity, Adapter, budget and plan-generation checks remain mandatory.

A rejection rolls back the business transaction, then persists SECURITY_GATE_BLOCKED in an independent short transaction. Original paid UNKNOWN reservations are untouched. Admission rechecks hashes/file membership at meaningful boundaries, never per Token. These bounded filesystem checks occur within the SQLite transaction; this trades write-lock duration for conservative freshness and should be optimized with a verified watcher/lease in a later phase. Filesystem changes between check and send remain possible without OS isolation.

`runtimeSecurityConsumer` consumes expiration/blocked events through the existing EventEngine/Inbox and calls Core.pauseForRuntimeSecurity. It pauses control state only, does not assert quiescence, terminate an Agent, release reservations or resend requests. The CLI Worker registers it. Hosts embedding their own registry must register it too. Reassessment allows explicit guarded resume; unknown running effects still require the original stop/isolation proof.

## CLI

Build first. Style follows the current flat CLI rather than inventing a second nested command parser:

```
npm run runtime-security -- configure <db> <project-id> <binding.json>
npm run runtime-security -- scan <db> <project-id> <scan.json>
npm run runtime-security -- scan-save <db> <project-id> <scan.json>
npm run runtime-security -- assess <db> <project-id>
npm run runtime-security -- gate <db> <project-id> <boundary> [role]
npm run runtime-security -- egress-preview <db> <project-id> WINDOWS_FIREWALL
```

Read commands: inventory, providers, plugins, processes, destinations, findings, assessments, drift, gate, report, egress-preview, egress-validate. They open the existing DB read-only; no migration/initialization is performed. scan is a dry run; scan-save persists. configure, assess, heartbeat and exception are explicit audit writes. CLI failures suppress raw parser messages/secret input; gate returns exit 2 when blocked. Output is JSON and report can be redirected by the operator. No apply-firewall command exists.

scan.json: `{ "runtime_profile_id":"fake", "roots":[{"path":"<explicit authorized directory>","layer":"profile"}] }`. Layers: bundle/profile/home/overlay plus unresolved system/project/plugin/unknown. `order` preserves explicitly known bundle/argv order. No source file may authorize an additional root through include. Binding JSON contains runtime_profile_id, mode and strict SecurityPolicy (see exported schema and integration fixtures). Environment values are available only through the host scanner API, not implicit process.env.
