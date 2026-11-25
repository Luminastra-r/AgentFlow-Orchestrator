# ADR 0010 — Scoped Runtime Security with durable admission

Accepted for the partial Phase 03A-0 implementation, 2026-11-04.

Keep one Core/EventEngine/Operation/Budget and existing AgentProfile/ModelRegistry. Add migration 007 only: immutable project-level security records and current project binding. Pre-Attempt inventory/audit evidence uses append-only records referencing file hashes, rather than inventing an Attempt to satisfy the existing execution Evidence schema.

Fixed-source research proves DSH home patch outranks profile, and composition is Cordis patch semantics. Do not substitute a generic system→user→project deep merge. Retain observations, classify unresolved semantics UNKNOWN and refuse real-runtime PASS. Full safe patch composition is deferred and explicitly limits delivery to PARTIAL.

Enforce at SQLite repository mutation boundaries so scoped kernels and event consumers cannot accidentally omit the gate. On rollback, persist a separate blocked event. Reuse the existing event Inbox for pause, never kill processes or erase unknown side effects. Legacy unbound projects are OBSERVE; an unattended host must explicitly bind ENFORCE/STRICT. No autonomous launcher is delivered.

Use data-only YAML/JSONC parsers pinned to exact versions. YAML 2.8.1 was rejected after npm audit identified a recursion advisory; pin 2.9.1 with a clean audit. No source configuration code is evaluated. Bound scans and deny links. Conservative boundary hash checks can hold a SQLite writer lock; future watchers need a verified freshness lease and cannot replace the gate with an untrusted boolean.

OS interface has preview only, always NOT_VERIFIED, with no execution method. Separate restricted identities, DNS/IPv6/redirect behavior, live process discovery and actual enforcement require Phase 4. A Fake test cannot upgrade this capability. This phase authorizes no real model calls or Agent-role development.
