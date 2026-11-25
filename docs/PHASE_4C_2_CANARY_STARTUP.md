# Phase 4C-2 — Live Canary Startup (Blocked)

STATUS: **LIVE_CANARY_BLOCKED**

No real DeepSeek prompt was sent. The no-pay preflight and canary dry-run passed
the runtime/model/session checks, but the paid gates are not satisfied.

## Verified readiness (no prompt, no cost)

Sources: `.test-data/phase4c2/dryrun-result.json`,
`.test-data/phase4b/preflight-final.json`.

| Check | Result |
| --- | --- |
| DSH starts | `0.2.2-rc.1`, real ACP process |
| ACP session | created, `OPEN`, then `CLOSED` |
| ACP model catalog | `["deepseek-official","deepseek-flash"]` |
| Model admission | `ADMITTED` |
| Provider call path | DSH `llm-deepseek`, Gateway `BYPASSED` |
| Host assembly | `AGENT_EXECUTION_LIVE_VERIFIED` |
| Canary composition | `PREPARED_ONLY`, `modelCalls: 0` |
| Credential | `AGENTFLOW_DSH_API_KEY` **MISSING** |
| Billing authorization | `billingConfigured: false` |
| Provider request sent | **no** |
| Provider cost | **0** |

## Blocking gaps

1. **Credential is missing.** `AGENTFLOW_DSH_API_KEY` is not set and the
   isolated DSH home has no credential document. No other project key may be
   used.
2. **No explicit paid authorization.** This phase prompt is not a spend
   authorization. A separate message must name the provider, model, credential
   reference, per-run and round budgets, tool scope, test repository and the
   cost-control basis.
3. **No billing authorization object.** The canary runner requires a
   `DshBillingAuthorization` bound to the project; none was supplied.
4. **No external account hard-limit attestation.** The current implemented
   gate accepts only `budget_enforcement: EXTERNAL_ACCOUNT_LIMIT_ATTESTED` with
   a non-empty `budget_enforcement_reference`. A risk-only approval without a
   hard limit is **not executable** by the current gate and would require a
   reviewed gate extension before use.
5. **No verified pricing snapshot.** Without it the run can record
   `DSH_RECORDED` usage but cannot produce an `ESTIMATED` cost; the cost stays
   `UNKNOWN` until reconciliation.
6. **No approved per-run caps.** `max_live_calls`,
   `max_provider_requests_per_prompt`, `max_prompt_bytes` and
   `max_estimated_units` must be chosen and approved. The provider-request cap
   is observed after the prompt, not a pre-send hard cap.
7. **No controlled-write approval.** The dry-run was read-only. Batch C needs a
   separate `CONTROLLED_WRITE` authorization and an approved write path.
8. **Residual request-count risk remains.** DSH 0.2.2-rc.1 has no verified
   pre-send cap on the number of provider requests inside one prompt. Retry is
   disabled and output is capped, but a tool-calling loop could issue more
   requests than the post-hoc cap.

## Safety controls already prepared

The paid canary overlay is
`.test-data/phase4c2/acp-paid-canary.patch.yml`:

- official `deepseek-official` endpoint, no custom `baseURL`;
- `apiKeyEnv: AGENTFLOW_DSH_API_KEY`;
- `maxTokens: 512`, `thinking: disabled`, `reasoningEffort: off`;
- `retryPolicy: { mode: normal, maxRetries: 0 }`;
- disabled: web, subagent, subagent-fork, subagent-control, workflow, pwsh,
  bash, jobs, skill tool, working-directory tool.

The read-only dry-run with this patch reached `PREPARED_ONLY` and closed the
session; no prompt or provider request was sent. The canary runner still runs
the real Node test after a controlled write; DSH itself cannot run shell
commands in this composition.

The standing sandbox is `read-only`, so the model's first `write` attempt may
be denied and then retried with `sandbox_permissions: workspace-write`. That
escalated retry is the one AgentFlow approves before the side effect. The
per-prompt request example allows six requests so a read + denied attempt +
escalated retry + final can fit; the cap is still checked after the prompt.

## What the user must provide

For an OpenAI-compatible third-party route, the provider/model/patch template
is in [THIRD_PARTY_OPENAI_COMPATIBLE_SETUP.md](./THIRD_PARTY_OPENAI_COMPATIBLE_SETUP.md).

1. Set the key in the current shell only; never paste it into chat or a file:

```powershell
$env:AGENTFLOW_DSH_API_KEY = '<value>'
```

2. Provide a verified pricing snapshot (or explicitly accept `UNKNOWN`
   estimate and post-hoc reconciliation). The canary config `pricing` object
   requires currency, unitsPerCurrency, input/output/cached prices,
   tokensPerPriceUnit, pricingVersion, verification and source.

3. Provide the paid authorization. The runner adds `project_id`; the config
   must contain the remaining fields:

```json
{
  "authorization_id": "phase4c2-live",
  "provider": "deepseek-official",
  "model": "deepseek-flash",
  "approved_model_value": "[\"deepseek-official\",\"deepseek-flash\"]",
  "credential_route": "API_KEY_ENV",
  "credential_reference": "AGENTFLOW_DSH_API_KEY",
  "max_live_calls": 1,
  "max_provider_requests_per_prompt": 6,
  "max_prompt_bytes": 262144,
  "max_estimated_units": 100,
  "external_account_limit_reference": "<provider account limit reference>",
  "budget_enforcement": "EXTERNAL_ACCOUNT_LIMIT_ATTESTED",
  "budget_enforcement_reference": "<attested hard-limit reference>",
  "approved_by": "<human identity>",
  "expires_at": "2026-12-31T00:00:00.000Z"
}
```

4. For Batch B, provide a read-only authorization:

```json
{
  "mode": "READ_ONLY",
  "allowed_tools": ["read", "glob", "grep"],
  "allowed_paths": ["<fresh mini-math-cli path>"],
  "allowed_commands": [],
  "allow_network": false,
  "workspace_alias": "canary"
}
```

5. For Batch C, provide a controlled-write authorization:

```json
{
  "mode": "CONTROLLED_WRITE",
  "allowed_tools": ["read", "write"],
  "allowed_paths": ["<fresh mini-math-cli path>"],
  "allowed_commands": [],
  "allow_network": false,
  "workspace_alias": "canary"
}
```

The workspace must not exist; the canary runner creates a fresh temporary Git
repository with the known `add()` defect and its test.

6. Use the paid overlay in `runtime.patchPath` and `execute: true` in the
   config. The CLI additionally requires `--execute-live`.

## Commands after authorization

Batch B (read-only):

```powershell
node dist/src/phase4a-canary.js .test-data/phase4c2/canary-ro-paid.json --execute-live
```

Batch C (controlled write):

```powershell
node dist/src/phase4a-canary.js .test-data/phase4c2/canary-rw-paid.json --execute-live
```

Expected gates: `REAL_TASK_PENDING_AUTHORIZATION` when billing is absent;
`BLOCKED_CREDENTIAL`, `BLOCKED_CREDENTIAL_ROUTE` or
`BLOCKED_BUDGET_ENFORCEMENT` when a gate is missing. A real prompt is sent only
after all gates pass; the runner records file integrity, real tool lifecycle,
permission decisions, DSH usage, request evidence and the Task Gate.

## Cost reconciliation after a run

- `DSH_RECORDED` usage comes from the DSH session log.
- `PROVIDER_REPORTED` and a provider request id are not available through ACP.
- `ESTIMATED` requires the supplied verified pricing snapshot.
- `SETTLED` requires the existing Ledger conditions; a DSH sum alone never
  becomes a provider invoice.
- If the provider console cannot be matched per request, retain
  `REAL_BILLING_RECONCILIATION_PENDING`.

## Stop point

No real read-only or repair canary was executed. The next action is an explicit
paid authorization with a credential value and a hard cost boundary, followed
by Batch B and then Batch C.
