# Phase 4B-LIVE report

PHASE: 4B-LIVE — Real DSH Prompt Execution, Billing Boundary & First Live Task

STATUS: **PARTIAL — `PASS — Real DSH Prompt & Tool Execution, Local Provider Scope`; `LIVE_PROVIDER_CANARY_PENDING`**

No paid provider credential exists and this phase does not authorize paid
spend. A real `@deepseek-ai/dsh@0.2.2-rc.1` process executed real ACP
`session/prompt` turns against a loopback Anthropic-Messages fixture. No public
model endpoint was contacted, no provider invoice exists and no Ledger charge
was settled.

## Real DSH execution

- DSH version: `0.2.2-rc.1`; isolated runtime and `DSH_HOME` unchanged from
  Phase 4A.
- Real ACP `session/prompt` executed through `DeepSeekHarnessAdapter`,
  `AgentOrchestrator`, `RoleInvocationService` and the shared EventEngine.
- Provider exit path: DSH `llm-deepseek` transport directly to the configured
  `baseURL` (`/v1/messages`). AgentFlow `ModelGateway` is **BYPASSED**.
- Local overlay selects `provider: deepseek-official`, `model:
  deepseek-flash`, a loopback `baseURL`, `apiKeyEnv:
  AGENTFLOW_LOCAL_TEST_KEY`, `maxTokens: 512`, a bounded `retryPolicy`, and a
  one-entry bounded model catalog. Only supported DSH config keys are used; no
  DSH source was modified.
- The fixture rejects any `x-api-key` other than its own non-secret marker, so
  no real credential can be accepted by it.
- Web, subagent and workflow tool rows are disabled by the overlay; the live
  request tool list confirms their absence.

### Observed scenarios

| Scenario | Result marker | Real tool lifecycle | Permission | Gate |
| --- | --- | --- | --- | --- |
| Read-only analysis | `REAL_DSH_PROMPT_LOCAL_PROVIDER_VERIFIED` | 1 `read` call + 1 result | none requested (read needs no approval) | **ACCEPTED** |
| Controlled write | `LOCAL_PROVIDER_CONTROLLED_WRITE_ACCEPTED` | 2 calls + 2 results | `allow_once` for `write` | **ACCEPTED** |
| Write denied | `LOCAL_PROVIDER_PERMISSION_DENIAL_VERIFIED` | write rejected, no side effect | `reject_once` | not submitted |
| Provider error | `LOCAL_PROVIDER_NO_RETRY_VERIFIED` | none | none | not submitted |
| Retry then success | `LOCAL_PROVIDER_RETRY_VERIFIED` | none | none | not submitted |

- Real file modification: `src/math.ts` only; Git diff clean and inside the
  approved file list; the repository's `node --test tests/math.test.ts` passed
  with exit code 0.
- Permission ordering observed from real DSH: **tool update before
  `session/request_permission`** (`TOOL_UPDATE_BEFORE_PERMISSION`). The ACP
  request itself carries only `toolCallId`; the trusted policy reads the
  already-received tool update (`title` = `write`, `rawInput.file_path`) and
  decides before DSH performs the side effect. A request without observed tool
  metadata is still rejected (fail-closed) and is covered by the controlled
  peer tests.
- Evidence: ACP protocol events, tool lifecycle, permission decision and
  ordering, file before/after hashes, Git diff, test report, DSH native usage,
  DSH request evidence and fixture request records are all durable under
  `.test-data/phase4b-live/*.db` and `*.evidence/`.
- Reproduction results: `.test-data/phase4b-live/result-{ro,rw,deny,err,retry}.json`.
- Reproduce with `npm run dsh-canary-local -- .test-data/phase4b-live/canary-local-rw.json --execute-local`.

## Provider and billing

- Provider/model: `deepseek-official` / `deepseek-flash` (ACP-admitted opaque
  value `["deepseek-official","deepseek-flash"]`).
- Real provider requests in the controlled-write scenario: **3** (initial
  prompt, after `read`, after `write`). Read-only scenario: **2**.
- Retry scenario: one forced HTTP 500 followed by exactly **one** retry; DSH
  logged `llm/retry` + `llm/retry-started`.
- Error scenario with `retryPolicy.maxRetries = 0`: exactly **one** attempt,
  no retry, dispatch `FAILED`, no Task acceptance.
- Usage source: DSH-owned session log. Controlled-write run: 330 input + 75
  output tokens, `DSH_RECORDED`; no provider request id is available.
- Quality: `PROVIDER_REPORTED` **not available** (no provider invoice);
  `DSH_RECORDED` usage present for successful turns; `ESTIMATED` only if a
  pricing snapshot is explicitly configured; `UNKNOWN` for failed attempts
  whose tokens were not logged.
- Paid provider cost: **0**. The loopback fixture records `NOT_APPLICABLE_LOCAL_TEST`.
- Real paid canary: **PENDING** (`LIVE_PROVIDER_CANARY_PENDING`).

### Request-level budget boundaries

| Limit | Enforceability |
| --- | --- |
| AgentFlow Dispatch Limit (`max_live_calls`) | **Enforced before send** by the durable live guard/operation count. |
| DSH Provider Request Limit | **No pre-send hard cap in DSH 0.2.2-rc.1.** A single prompt may make multiple model requests (one per tool step). The AgentFlow per-prompt cap is checked **after** the prompt from the DSH log; the loopback fixture's request cap is test-only. A paid canary therefore requires an external account-level limit and must remain fail-closed without one. |
| Retry Limit | **Enforced** by DSH `llm-deepseek.retryPolicy`; `maxRetries: 0` produced one attempt, `maxRetries: 1` produced exactly one retry. |
| Output Token Limit | **Enforced** at serialization: `maxTokens` / catalog `maxTokens` (512) appears as `max_tokens: 512` on every fixture request. |
| Subagent / Child Model Calls | **Removed for this canary** by disabling subagent, workflow and web tool rows in the overlay. Not proven as a general per-prompt cost cap for other compositions. |
| Token / Cost Hard Limit | No provider-metered pre-send cap. `UNKNOWN` must not be described as budget-controlled. |

## Runtime

- Session close: confirmed by the canary path; dispatch success/close evidence
  is required before Gate submission.
- UNKNOWN: a failed provider attempt is recorded as `FAILED`, never as Task
  success; a lost response would retain `UNKNOWN` and must not be replayed.
- Workspace Fence: taken before dispatch and released only for a confirmed
  closed session with settled operations; no UNKNOWN release is forced.
- Tool permission: fail-closed default; only the exact observed tool/path
  combination can be approved.
- Isolation: workspace confinement exists for **writes**; reads are not
  confined by the current DSH file sandbox. No OS sandbox is verified. Any paid
  canary must be treated as read-boundary-unverified.

## Verification

- `npm run build`: PASS.
- `npm run typecheck`: PASS.
- `npm test`: **1096/1096 PASS**, concurrency 4 (previous 1091 plus 5 new
  local-provider and budget-enforcement tests).
- Migrations `001`–`010` unchanged; no `011` was added.
- Paid canary is not part of `npm test`; local scenarios are explicit CLI runs.

## Paid canary gate (not executed)

A real paid canary requires all of the following in one explicit authorization:
provider `deepseek-official`, model `deepseek-flash` (or a newly admitted exact
model value), a protected credential reference with a present value, a
per-prompt request cap, a round cap, an external account-level limit, a
controlled repository, an exact tool/path/command scope, and a read-only or
controlled-write mode. The billing authorization must also set
`budget_enforcement: EXTERNAL_ACCOUNT_LIMIT_ATTESTED` with a non-empty
`budget_enforcement_reference`; otherwise paid execution returns
`BLOCKED_BUDGET_ENFORCEMENT` before any prompt. Without all of them the existing
guard returns `REAL_TASK_PENDING_AUTHORIZATION` or a `BLOCKED_*` status before
any prompt.

## Unresolved

- Real provider bill reconciliation and provider request ids.
- Production OS-level isolation and a read boundary.
- Hard pre-send model-request/cost cap for paid DSH execution.
- Real multi-Agent parallelism, cross-window live execution and unattended
  long-running operation.
- Human identity authentication for paid authorization.
