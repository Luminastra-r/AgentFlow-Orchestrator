# Phase 4A — Live Canary Runbook

Status: **implementation complete, live execution `REAL_TASK_PENDING`**

The canary path is built and dry-run verified against real DSH. No paid model
request was sent because this machine has no DSH account/credential and no
explicit paid authorization was granted.

## 1. What is already proven without a model call

`npm run dsh-canary -- <config.json>` in `execute:false` mode performs the full
AgentFlow setup, then closes the real DSH session. Both `READ_ONLY` and
`CONTROLLED_WRITE` setup dry-runs were verified.

- Project → PlanVersion → Task → Attempt created by AgentFlow.
- Real Agent Profile, Role Contract and Context Package.
- Real DSH Session created through `AgentOrchestrator`.
- Host Assembly = `AGENT_EXECUTION_LIVE_VERIFIED`.
- Budget account, live authorization digest and call-limit guard present.
- Session closed and confirmed.
- `modelCalls: 0`, `providerBilling: NOT_STARTED`.

Observed dry-run result (controlled test scope):

```json
{
  "status": "PREPARED_ONLY",
  "mode": "READ_ONLY",
  "hostAssembly": "AGENT_EXECUTION_LIVE_VERIFIED",
  "sessionClosed": true,
  "modelCalls": 0,
  "providerBilling": "NOT_STARTED"
}
```

`execute:true` additionally requires the explicit CLI flag `--execute-live`.
Without it the CLI refuses before any session or prompt is created.

## 2. Mandatory paid authorization

Before a real prompt, all of the following must exist:

1. An explicitly approved provider and model.
2. A protected credential reference usable by the isolated DSH home/account.
3. A per-run and cumulative budget cap.
4. Approved tools, workspace and paths.
5. A conservative stop policy when usage is unknown.

`LiveDshAuthorizationSchema` is the durable form of this approval:

| Field | Meaning |
| --- | --- |
| `authorization_id` | Immutable approval identity |
| `project_id` | Exact AgentFlow project (injected by the canary harness) |
| `approved_provider` / `approved_model` | Provider and model reported in the run record |
| `approved_model_value` | Exact opaque value advertised by DSH `session/new` |
| `mode` | `READ_ONLY` or `CONTROLLED_WRITE` |
| `allowed_tools` | Exact DSH tool names (for example `read`, `glob`, `grep`, `write`, `pwsh`) |
| `allowed_paths` | Absolute roots; the workspace must be inside them |
| `allowed_commands` | Exact command strings; `*` and multiline commands are rejected |
| `allow_network` | Default false |
| `workspace_alias` | Exactly one AgentFlow workspace |
| `max_live_calls` | Durable dispatch-seat limit |
| `max_estimated_units` | Per-invocation pre-send estimate ceiling |
| `external_account_limit_reference` | The external account limit relied on instead of AgentFlow settlement |
| `approved_by` / `expires_at` | Human approval and hard expiry |

The guard is evaluated again at dispatch time. It rejects a changed project,
workspace alias, model value, provider/model pair, expired authorization, or an
exhausted call limit. Every real dispatch is recorded with provider
`dsh-agent-live`, so the call cap survives restarts.

## 3. Permission and tool boundary

`session/request_permission` is answered only by the trusted policy; without a
policy the answer stays `cancelled` (fail closed).

- Read tools: `read`, `read_image`, `glob`, `grep`; optional path must stay
  inside `allowed_paths` and the authorized workspace.
- Write tools: `write`, `edit`, `apply_patch`, `str_replace_editor`; allowed only
  in `CONTROLLED_WRITE`, with a disclosed in-workspace path.
- Command tools: `pwsh`, `bash`, `shell`, `terminal`, `run_command`; allowed only
  in `CONTROLLED_WRITE`, and only for an exact `allowed_commands` string.
- Network/MCP/unknown tools: rejected. Unknown tool metadata or a missing
  `tool_call` observation is rejected.
- Every decision becomes `AGENT_PERMISSION_DECISION` evidence.

The permission request carries only a tool-call id. The policy correlates it to
the preceding `tool_call` update (`title`, `rawInput`). If that observation is
absent, the request is rejected rather than default-allowed.

Setting the DSH workspace root is not treated as OS isolation. Phase 4A does not
claim filesystem containment beyond the declared paths and the permission policy.

## 4. Canary repository

`prepareControlledRepository` creates an independent Git repository outside the
AgentFlow source tree with:

- `src/math.ts` — `add` intentionally subtracts.
- `src/format.ts`, `src/cli.ts`, `tests/math.test.ts`, `README.md`.
- A baseline commit and a `node --test tests/math.test.ts` command.

`inspectCanaryDiff` fails closed if any changed/untracked file is outside the
authorized write list. `runCanaryTest` runs the real Node test command with a
sanitized environment and bounded output.

## 5. Canary 1 — read-only real Agent task

Task: read the repository, analyze `add`, return file references and a fix
recommendation, modify nothing.

Required verification:

- Real DSH session and real approved model.
- Context Package and Role Invocation identity.
- Actual tool reads observed in `session/update`.
- Zero file modification (Git diff empty).
- AgentFlow records the correlated response as `FILE_ARTIFACT`
  (`kind=ANALYSIS_REPORT`) and `AGENT_USAGE_OBSERVABILITY`.
- Operation settles; Task Gate judges the result.
- Session closes and the writer fence is released only after confirmed stop.

## 6. Canary 2 — minimal controlled code change

Only after Canary 1 and with write-safe conditions:

Task: fix `add` in `src/math.ts`, run the approved test.

Verification order:

1. Real DSH modifies only `src/math.ts`.
2. `inspectCanaryDiff` confirms no other path changed.
3. AgentFlow runs `node --test tests/math.test.ts` itself.
4. AgentFlow records `FILE_ARTIFACT` (git diff), `GIT_DIFF_VERIFICATION`,
   `TEST_REPORT` with the current snapshot digest.
5. Original `ExecutionGate.submit` decides the Task. DSH's natural-language
   response is never the acceptance authority.
6. Writer fence is released only after a confirmed session close.
7. A failed diff, test or operation yields `CANARY_VERIFICATION_FAILED` or
   `CANARY_EXECUTION_NOT_CONFIRMED`, never a fabricated acceptance.

## 7. Command

```powershell
# Dry run: full AgentFlow chain + real DSH session, no prompt, no cost
npm run dsh-canary -- <canary-config.json>

# Paid run: only with approved provider/model, credential and budget
npm run dsh-canary -- <canary-config.json> --execute-live
```

Config template (no secret fields exists; credentials belong to the isolated
DSH home/account, never to this file):

```json
{
  "runtime": {
    "executable": "C:\\Program Files\\nodejs\\node.exe",
    "entry": "<absolute>/node_modules/@deepseek-ai/dsh/lib/bin.js",
    "dshHome": "<absolute isolated dsh home>",
    "profile": "acp",
    "permissionMode": "read-only",
    "expectedVersion": "0.2.2-rc.1"
  },
  "workspace": "<absolute new canary repository>",
  "database": "<absolute canary database>",
  "evidenceRoot": "<absolute canary evidence root>",
  "mode": "READ_ONLY",
  "model": {
    "provider": "deepseek-official",
    "model": "deepseek-v4-flash",
    "opaque": "[\"deepseek-official\",\"deepseek-v4-flash\"]"
  },
  "authorization": {
    "authorization_id": "phase4a-readonly-canary-1",
    "approved_provider": "deepseek-official",
    "approved_model": "deepseek-v4-flash",
    "approved_model_value": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
    "mode": "READ_ONLY",
    "allowed_tools": ["read", "glob", "grep", "read_image"],
    "allowed_paths": ["<absolute new canary repository>"],
    "allowed_commands": [],
    "allow_network": false,
    "workspace_alias": "canary",
    "max_live_calls": 1,
    "max_estimated_units": 1,
    "external_account_limit_reference": "EXTERNAL_ACCOUNT_LIMIT_REFERENCE",
    "approved_by": "<human approver>",
    "expires_at": "2026-12-31T00:00:00.000Z"
  },
  "execute": false,
  "timeoutMs": 300000
}
```

## 8. Billing semantics

DSH owns the provider request. ACP exposes:

- `usage_update`: context occupancy (`used`, `size`), not billable tokens.
- No provider request id.
- No input/output token billing fields.
- No price or currency.

Therefore AgentFlow records `AGENT_USAGE_OBSERVABILITY` with
`billingStatus=UNKNOWN`, `provider_billing=UNKNOWN`, `settled=false`. It never
writes an estimated value as SETTLED. Before a paid call, the only provable
limits are the approved estimate cap, the durable call cap and the declared
external account limit.

## 9. Recovery verification status

| Check | Status |
| --- | --- |
| D1 normal close | Verified against real DSH: close confirmed, remote `session/list` reports CLOSED |
| D2 disconnect with lost prompt response | Covered by existing Fake regression; real paid prompt not executed. Operation stays UNKNOWN, no resend |
| D3 process exit | Verified against real DSH: exit detected (`reason=EXIT`), session becomes UNKNOWN, health UNAVAILABLE, exit evidence recorded |
| D4 restart recovery | Real `session/resume` after close verified through the adapter; cross-process SQLite recovery remains the existing covered path |
| D5 cancel | Fake regression only; real `session/cancel` has no ACK and is not treated as confirmed |
| D6 budget boundary | Durable call cap and estimate ceiling implemented; no paid call was started |

## 10. Pending authorization

To move from `REAL_TASK_PENDING` to
`PASS — Phase 4A Real DSH Single-Task Canary, Controlled Test Scope`, a human
must supply the fields in section 2 for the isolated DSH home, confirm the
provider account limit, and run with `--execute-live`. Until then no claim of
live model execution, real token usage or real billing is made.
