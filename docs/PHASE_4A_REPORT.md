# Phase 4A report

PHASE: 4A — Real DeepSeek Harness Integration & First Live Engineering Canary

STATUS: **PARTIAL — `PASS — Phase 4A Real DSH Protocol Integration`; `REAL_TASK_PENDING`**

The protocol/runtime integration is executed against a real installed DSH. The
paid live engineering canary is implemented but not executed because this
machine has no DSH account/credential and no explicit paid authorization. No
real model request, tool execution or provider charge is claimed.

## Runtime

- DSH version: `@deepseek-ai/dsh@0.2.2-rc.1`.
- Reference commit: `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` (release 0.2.2-rc.1).
- Installation: project-isolated `.test-data/phase4a/dsh-runtime`; isolated
  `DSH_HOME`; no user DSH home or configuration modified.
- ACP profile: `acp`, started as `node <entry> --profile acp`.
- ACP handshake: protocol 1; `session/list`, `session/resume`, `session/close`
  advertised; `agentInfo` name `deepseek-harness-acp`, version `0.0.1` (the
  package version is proven separately by the CLI version probe).
- Session create/query/close:
  - `session/new` created a real external session UUID.
  - Local status `OPEN`.
  - `session/close` confirmed.
  - `session/resume` restored the same external identity.
  - `session/list` after close returned the session; AgentFlow probe source
    `REMOTE_QUERY`, status `CLOSED`.
- Capability matrix: full table in [PHASE_4A_DSH_RUNTIME.md](PHASE_4A_DSH_RUNTIME.md).
  `session_creation`, `session_resume`, `session_close` are runtime-verified;
  `task_submission`/`event_streaming` are not upgraded because no prompt was
  sent; `usage_reporting`, `event_replay`, `agent_preset_selection` and
  `idempotent_submission` remain unsupported/partial.
- Unsupported methods are not advertised as supported and are not called.

## Integration

- Reused adapter: existing `DeepSeekHarnessAdapter` + `StdioJsonRpcPeer`.
  No second session runtime, no SDK duplicate.
- Host Assembly: `AGENT_EXECUTION_LIVE_VERIFIED` on the canary host
  (all components present, probe bindings verified, no unresolved dependency).
- Role Invocation identity: project, PlanVersion, Task, Attempt, execution
  generation, role contract, Context Package, workspace, approved profile and
  opaque model value are assembled into the real prompt envelope
  (`agentflow-real-context-v1`); session and operation identity remain bound
  through the existing Agent Session / Dispatch / External Operation records.
- Context: the existing Context Package is serialized as data-only content; the
  prompt states that context cannot alter task constraints, tools, workspace or
  budget.
- Operation: every live dispatch uses the durable `dsh-agent-live` provider and
  is guarded by the existing OperationService, Attempt and Workspace Fence path.
- Security/permission: `session/request_permission` is fail-closed; unknown
  tool, missing metadata, path escape, unlisted command, MCP/network, or no
  policy is rejected/cancelled. `AGENT_PERMISSION_DECISION`, `AGENT_PROCESS_EXIT`
  and `AGENT_USAGE_OBSERVABILITY` evidence are recorded.
- Session persistence/recovery: real resume works; driver-side `getSession`
  remains local-only and `probeSession` uses `session/list` for inactive
  persisted sessions.
- Real execution gate: absent/expired/mismatched authorization, wrong workspace,
  wrong opaque model value or exhausted call cap blocks dispatch.

## Real Canary

- Real DSH connection: **yes** (protocol and process-level).
- Real provider connection: **no**.
- Real model invocation: **no**.
- Real tool execution: **no** (no prompt, therefore no tool lifecycle).
- Code modification: **no**.
- Task Gate judgment: not exercised on a live result; the existing Execution
  Gate remains the only authority for a future live result.
- Real stop proof: `session/close` confirmed on real DSH; process exit is
  detected and produces UNKNOWN, never success.
- Actual permission boundary: read-only preflight; canary harness defaults to
  read-only with explicit authorization; write mode requires
  `CONTROLLED_WRITE`, exact paths/commands and a bound Writer Fence.

Dry-run through the AgentFlow host (real DSH session, no prompt):

```json
{
  "status": "PREPARED_ONLY",
  "hostAssembly": "AGENT_EXECUTION_LIVE_VERIFIED",
  "sessionClosed": true,
  "modelCalls": 0,
  "providerBilling": "NOT_STARTED"
}
```

## Billing

- Provider/model: not invoked. Declared live candidate is
  `deepseek-official / deepseek-v4-flash`, but no charge was created.
- Real usage source: none. ACP `usage_update` is context occupancy only.
- Confirmed cost: none.
- Estimated cost: none settled.
- UNKNOWN: all real provider billing, token counts, cache hits and price
  remain UNKNOWN until Phase 4B.
- Budget cap: durable `max_live_calls` dispatch-seat guard, per-invocation
  estimate ceiling, expiry, and explicit external-account-limit reference.
  AgentFlow never writes an estimated value as SETTLED.

## Verification

- L1: real DSH boot, `initialize`, capability matrix, session
  create/resume/list/close (multiple runs).
- L2: one real DSH single-session lifecycle through the existing AgentFlow
  adapter, one real-DSH process-exit observation, and full AgentFlow host
  dry-runs in both `READ_ONLY` and `CONTROLLED_WRITE` modes (no prompt).
- L3: one full unit/integration regression at phase close.
- Complete tests: **1077 / 1077 passed**, 0 failed, 0 skipped, 0 cancelled
  (`node --test --test-concurrency=4`).
- Original 1067 tests preserved; 10 new default tests cover live authorization,
  permission policy, runtime inventory/version probe and the controlled canary
  repository. Two additional real-DSH live tests (`tests/live/`) are opt-in and
  are not executed by `npm test`.
- build/typecheck: pass.
- Migration 001–010 unchanged; 001–007 file hashes match the protected baseline;
  008–010 unchanged by timestamp/content review; no Migration 011.
- Paid model canary is a separate opt-in command (`npm run dsh-canary --
  <config> --execute-live`) and is not part of the default `npm test`; default
  tests create no provider request or cost.

## Unresolved

- Real provider billing and Ledger reconciliation (Phase 4B).
- Production OS isolation and untrusted-writer containment.
- Real multi-session parallel DSH workers.
- Long-running unattended operation and real Night Dev.
- Human identity/approval authentication for live authorization.
- Real cancellation confirmation without an ACP ACK.
- Prompt-level live tool metadata ordering (permission request vs `tool_call`
  update) has not been observed with a paid prompt.

## Next Phase

Phase 4B — Real Billing, Permission & Runtime Boundary Validation.
