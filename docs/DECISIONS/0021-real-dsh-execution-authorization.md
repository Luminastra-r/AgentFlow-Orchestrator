# ADR 0021 — Real DSH execution authorization and transport declaration

Date: 2026-11-08
Phase: 4A
Status: Accepted

## Context

Phase 4A connects the existing AgentFlow role/agent control plane to an installed
DeepSeek Harness over ACP. The ACP handshake does not identify the package
version (`agentInfo.version` is `0.0.1` for both the test peer and the real
server), the ACP surface does not expose billable token usage, and real tool
execution raises client-side permission requests. Allowing real execution by
default would let an unverified peer or an unbounded paid call enter the
existing Fake-only host path.

## Decision

1. **One adapter, one session runtime.** Reuse `DeepSeekHarnessAdapter` and
   `StdioJsonRpcPeer`; the official SDK is not a second runtime.
2. **Explicit transport declaration.** The adapter's `transportKind` is
   `TEST_PEER` by default. A real runtime must be declared as `REAL_DSH` and
   must also pass `probeDshVersion` with an exact declared version. The host
   never infers a real runtime from ACP frames.
3. **Real context protocol.** `REAL_DSH` negotiates
   `agentflow-real-context-v1`; the Fake peer keeps
   `agentflow-fake-context-v1`. Host Assembly requires the matching protocol and
   rejects cross-use.
4. **Explicit live authorization.** `ComposeRuntimeHostOptions.liveExecution`
   carries a strict, expiring authorization (project, workspace, opaque model
   value, provider/model, mode, tools, paths, exact commands, call cap, estimate
   cap, external account limit reference, approver). Without it the host reports
   `AGENT_EXECUTION_REAL_NOT_VERIFIED`.
5. **Durable dispatch seats.** Every live operation uses provider
   `dsh-agent-live`; the guard counts those operations inside the dispatch
   transaction, so `max_live_calls` survives restarts and concurrent
   composition.
6. **Fail-closed permission policy.** Only `session/request_permission` reaches
   the policy. Unknown tools, missing tool metadata, path escapes, unlisted
   commands, MCP and network access are rejected. A missing policy cancels.
7. **Billing stays UNKNOWN.** ACP context occupancy is recorded as
   observability evidence only. AgentFlow never writes it as a settled model
   charge or as a provider request identity.
8. **Host Assembly gate.** A real host is verified only when the live
   authorization is current, the adapter declares the real context protocol, the
   real session lifecycle probes are bound, and the existing model/security
   component graph is complete.

## Consequences

- The Fake regression suite remains unchanged and cannot be promoted into a
  real execution claim.
- Real execution requires a human-issued authorization and a declared installed
  runtime; accidental live runs fail closed.
- Real provider billing remains unresolved until Phase 4B, so the live canary is
  limited to approved, bounded test resources.
- The host gains one new scope value (`AGENT_EXECUTION_LIVE_VERIFIED`) without a
  second scheduling or session stack.
