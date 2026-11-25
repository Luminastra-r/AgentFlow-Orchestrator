# Phase 4B report

PHASE: 4B — First Real Agent Delivery, Provider Usage Integrity & Runtime Permission Validation

STATUS: **PARTIAL — `PASS — Phase 4B Non-Billing Integration & Canary Readiness`; `LIVE_MODEL_CANARY_PENDING`**

No real provider request, tool execution, code modification or Task acceptance
was produced. The machine has no DSH credential and this prompt does not
authorize paid provider spend. No simulated result is reported as a real model
success.

## Runtime

- DSH: `@deepseek-ai/dsh@0.2.2-rc.1` (reference commit
  `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159`).
- Isolated installation and `DSH_HOME` from Phase 4A remain unchanged.
- ACP profile `acp`, with a project-local overlay selecting
  `provider: deepseek-official`, `model: deepseek-flash`, and
  `apiKeyEnv: AGENTFLOW_DSH_API_KEY`.
- Real ACP session lifecycle was re-verified: create, close, list-after-close
  and resume.

## Provider and model

- Provider route: `deepseek-official` API-key route (account route code is also
  implemented and must be bound to `deepseek-account` plus an isolated attested
  login).
- Model: `deepseek-flash`; the ACP session advertised exactly
  `["deepseek-official","deepseek-flash"]`.
- `deepseek-v4-flash` from Phase 4A was **not** assumed current. It is not
  treated as a verified served model in this phase.
- Model catalog source: live ACP `session/new` configuration options
  (`ADMITTED`), not a hardcoded model list.

## Credential route

- API-key route reads only the declared protected environment reference and
  injects it into the DSH child environment. The value is never persisted,
  printed or placed in evidence.
- Account route requires an isolated account-state reference and explicit
  human sign-in attestation; without both it is not admitted. Its status is
  `ACCOUNT_ATTESTED_UNVERIFIED` even when admitted, because no request proves the
  server session.
- Current machine result: `AGENTFLOW_DSH_API_KEY` is **MISSING**.
- A discovered credential alone does not authorize paid execution.

## Real request accounting

| Item | Result |
| --- | --- |
| Real model requests | **0** |
| Real tool executions | **0** |
| Real code modifications | **0** |
| Real tests produced by the agent | **0** |
| Task Gate on live output | **Not exercised** |
| Real provider cost | **0 confirmed** |
| Pending reconciliation | **0** (no live request exists) |
| UNKNOWN | Any future live provider token/cost until Phase 4B live authorization and Phase 4C reconciliation |
| Provider request id | **UNAVAILABLE** |
| ACP usage_update | Context occupancy only; not billable |
| DSH native usage | Reader implemented for `assistant/message.data.usage`; no live usage exists |
| Ledger settlement | **None**; no real request, no SETTLED entry |
| Billing status | `UNKNOWN` / `LIVE_MODEL_CANARY_PENDING` |

## Integration

- Provider call path audited: DSH `llm-deepseek` transport initiates the request;
  AgentFlow `ModelGateway` is **BYPASSED**. Retry ownership sits in DSH.
- `DSH_PROVIDER_CALL_PATH` evidence records bypass, provider/model, retry owner,
  default output control, unavailable provider request id and possible child
  model calls.
- Billing authorization is a separate, expiring, project-scoped approval and is
  checked inside the dispatch transaction before the seat/prompt leaves.
- Credential and model admission are checked before the prompt; missing
  credential or non-advertised model fails closed.
- `DSH_BILLING_ADMISSION` evidence records the authorization digest, credential
  route/status, model admission, prompt bytes, caps and external account limit
  reference.
- Permission policy remains fail-closed. Both permission-before-`tool_call` and
  `tool_call`-before-permission orders were tested with the controlled peer; the
  former rejects due to missing metadata.
- `AGENT_PERMISSION_DECISION`, `AGENT_TOOL_LIFECYCLE`, `FILE_INTEGRITY_BEFORE/AFTER`,
  Git diff, test report, session quiescence and the original Execution Gate
  complete the planned evidence chain.
- Session close/resume and real process-exit UNKNOWN handling from Phase 4A
  remain intact.

## Verification

- L1: provider/auth/model admission, permission ordering, native usage parser,
  billing guard, UNKNOWN behavior (targeted tests).
- L2: real DSH preflight and two real AgentFlow host dry-runs:
  - read-only without credential;
  - billing boundary with missing credential.
  Both returned `PREPARED_ONLY`, real session closed, `modelCalls: 0`.
- L3: final `npm run build`, `npm run typecheck`, full unit/integration
  regression with concurrency 4.
- Full default suite: **1091 / 1091 passed**, 0 failed, 0 skipped, 0 cancelled.
- Original 1077 tests preserved; 14 new tests cover credential admission,
  model admission, billing guard, native usage, permission ordering and canary
  non-authorization paths.
- Two real-DSH live tests remain opt-in and are not part of `npm test`.
- Migration 001–010 unchanged; no Migration 011; protected 001–007 hashes still
  match the baseline.
- Paid execution remains a separate opt-in command and is never triggered by CI
  or `npm test`.

## Unresolved / not verified

- Real paid live canary and real tool execution.
- Real Provider bill vs DSH-recorded usage reconciliation; no SETTLED cost exists.
- Account route server-session proof.
- Real permission/tool ordering under a paid DSH prompt.
- Per-prompt provider request cap is post-execution only; DSH retries and child
  calls may exceed the approved count, in which case acceptance is blocked.
- Output token cap cannot be set through ACP; DSH model/default limits apply.
- Production OS isolation, multi-session real parallelism and unattended Night
  Dev remain unverified.
- Human identity/approval authentication for live authorization remains open.

## Next Phase

Phase 4C — Real Autonomous Delivery Validation:

1. L1: multiple real dependent Tasks auto-execute and pass formal acceptance.
2. L2: one real prototype across processes, sessions and price windows.
3. L3: multi-Milestone delivery to a release candidate.

L2/L3 must be judged by real artifacts, tests, acceptance and cost records, not
by elapsed runtime.
