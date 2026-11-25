# Phase 4B — Permission, Evidence & Canary Readiness

Status: **code and no-cost verification complete; live model canary pending**

## 1. Permission ordering

ACP `session/request_permission` carries a `sessionId` and `toolCallId`, but the
permission payload does not prove the tool kind, target path or command. AgentFlow
therefore correlates it to the preceding `session/update` `tool_call` record.

Rules:

- Observed tool metadata is required before a policy can allow a tool.
- If the permission request arrives before the corresponding `tool_call`
  update, the observation is missing and the request is rejected. The code does
  not assume a fixed ordering.
- If the metadata arrives first, the policy evaluates the exact tool name, raw
  input, path, command and workspace.
- Unknown tool, missing metadata, path escape, unlisted command, MCP or network
  access is rejected.
- Without a policy every request stays `cancelled`.
- Every decision is recorded as `AGENT_PERMISSION_DECISION` evidence.

Two integration tests exercise both wire orders with the controlled ACP peer:

| Order | Expected |
| --- | --- |
| permission before `tool_call` | `reject-once`, fail closed |
| `tool_call` before permission | `allow-once` for a permitted read |

The first real prompt must still confirm the same ordering against the installed
DSH runtime; that was not possible without a credential.

## 2. Tool boundary for a real write canary

Allowed only with an explicit `CONTROLLED_WRITE` live authorization:

- One temporary Git repository and one authorized workspace alias.
- Approved read tools (`read`, `glob`, `grep`, `read_image`).
- Approved write tools (`write`, `edit`, `apply_patch`, `str_replace_editor`) on
  disclosed paths inside the workspace.
- Exact approved shell command strings (`pwsh`/`bash`) and workspace workdir.
- Explicit read/write roots in the Role Contract.

Denied by default: unknown commands, network, MCP, user-home access, writes
outside the declared list, undeclared working-directory changes, DSH config
changes and credential reads. The prompt's instructions are not treated as the
security boundary; the permission policy and workspace checks are.

## 3. Evidence chain

| Evidence | Source |
| --- | --- |
| Session identity / create / resume / close | ACP lifecycle + `AGENT_RECONNECTED` / `AGENT_SESSION_CREATED` observations |
| Prompt send and response | Operation record + `AGENT_PROTOCOL_EVENT` |
| Permission decision | `AGENT_PERMISSION_DECISION` (`SYSTEM_VERIFICATION`) |
| Tool invocation and result | `AGENT_TOOL_LIFECYCLE` plus raw `AGENT_PROTOCOL_EVENT` |
| File baseline and after hashes | `FILE_INTEGRITY_BASELINE` / `FILE_INTEGRITY_AFTER` |
| Git diff | `GIT_DIFF_VERIFICATION`, `FILE_ARTIFACT(kind=GIT_DIFF)` |
| Test execution | AgentFlow-run `TEST_REPORT` with command, exit code and snapshot digest |
| Session terminal state | ACP close + `AGENT_EXECUTION_LOG` quiescence |
| Task judgment | Original `ExecutionGate.submit` |
| Provider topology | `DSH_PROVIDER_CALL_PATH` |
| Provider usage | `DSH_NATIVE_USAGE` / `DSH_USAGE_COST_ESTIMATE` |
| Billing admission | `DSH_BILLING_ADMISSION` |

Agent text saying “tests passed” is never treated as a test result. The canary
runs the approved test command itself and records the exit code.

## 4. Canary commands

```powershell
# Full AgentFlow setup + real DSH session, no prompt, no cost
npm run dsh-canary -- .test-data/phase4b/canary-ro-config.json

# Paid run: requires config.execute=true plus the explicit flag
npm run dsh-canary -- <config.json> --execute-live
```

Before an execute run the harness checks, in order:

1. Billing authorization exists.
2. Credential route is admitted (`PRESENT` for API key, or
   `ACCOUNT_ATTESTED_UNVERIFIED` for an attested isolated account).
3. Billing credential route/reference matches the admission.
4. Billing and live authorization project/model/value match.
5. ACP `session/new` advertises the exact opaque model value.
6. The dispatch guard admits billing, credential, model, prompt bytes and seat
   caps.
7. After the prompt, the DSH session log must contain readable usage and the
   observed model steps must not exceed `max_provider_requests_per_prompt`.
8. Only then are Git diff, file hashes, real Node tests, `FILE_ARTIFACT` and the
   original Task Gate applied.

Any earlier failure returns a non-success status; it never fabricates an
acceptance.

## 5. No-cost scenarios verified

| Scenario | Result |
| --- | --- |
| A: no credential | Preflight and canary return `MISSING`; no prompt; `modelCalls: 0` |
| B: credential discovered but no billing authorization | `REAL_TASK_PENDING_AUTHORIZATION`; no repository, session or prompt is created |
| E: permission/tool overreach | Fail-closed policy reject; `AGENT_PERMISSION_DECISION` recorded |
| F: sent request / lost response | Existing Fake regression keeps Operation UNKNOWN, no resend, budget held |
| Billing boundary without credential | Host dry-run reaches `PREPARED_ONLY`; guard status shows `credential_status: MISSING`; no prompt |
| Model admission | Real ACP session advertises `["deepseek-official","deepseek-flash"]`; admission `ADMITTED` |

## 6. Paid canary prerequisites

Still required from the user:

- An approved provider and exact model.
- A protected credential reference for the isolated DSH home, or an isolated
  account login plus explicit sign-in attestation.
- A per-run and cumulative budget cap, and the external account limit relied on
  because DSH owns the provider call.
- An approved read-only or controlled-write workspace and tool list.
- A readable DSH native session log path for `DSH_RECORDED` usage; otherwise the
  canary blocks Task acceptance with `BLOCKED_USAGE_UNVERIFIABLE`.

Until those exist, the correct result is `LIVE_MODEL_CANARY_PENDING`, not a
claimed real delivery.
