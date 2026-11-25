# Phase 4B — Provider Admission, Authentication & Usage Governance

Status: **implementation complete; no paid request executed**

## 1. Audited provider call path

Fixed installed version: `@deepseek-ai/dsh@0.2.2-rc.1` (reference commit
`fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159`).

Decision: **DSH owns the model request**.

| Question | Observed answer |
| --- | --- |
| Request initiator | DSH `llm-deepseek` Messages transport |
| Provider route | `deepseek-official` API-key route or `deepseek-account` account route |
| AgentFlow ModelGateway | **Bypassed** for real DSH prompts |
| Retry owner | DSH (`llm-retry`), not AgentFlow |
| Maximum output control | DSH model/default catalog; ACP does not expose a per-prompt cap |
| Child model calls | Possible from tool follow-up turns, titles, compaction or subagents |
| Provider request id | Not exposed by ACP and not written as a stable field in the session log |
| Billable usage | Not exposed by ACP `usage_update` |
| DSH-recorded usage | Available in the DSH-owned native session log as `assistant/message.data.usage` |
| Real provider invoice | Not available in this phase |

The code records this topology as `DSH_PROVIDER_CALL_PATH` evidence with
`gateway: BYPASSED`, `initiator: DSH_LLM_TRANSPORT`, `retry_owner: DSH` and
`provider_request_id: UNAVAILABLE`. AgentFlow never claims a model request
passed through its `ModelGateway` merely because it created an Operation.

## 2. Authentication routes

Both routes are implemented as explicit, mutually exclusive configurations.

### API key route (`API_KEY_ENV`)

- Isolated `DSH_HOME`.
- Project-local `--patch` overlay sets the DSH plugin `apiKeyEnv` to an
  AgentFlow-approved environment name.
- Phase 4B canary uses `AGENTFLOW_DSH_API_KEY`; the value is read from the
  protected process environment and injected only into the DSH child environment.
- The value is never written to source, JSON config, command-line arguments,
  logs, evidence or reports.
- Missing or malformed value fails closed before a prompt; a credential alone
  does not authorize paid execution.
- DSH's own credential-store precedence still applies, but this phase does not
  write to the isolated DSH credential file.

Example overlay (no secret content):

```yaml
- id: acp
  config:
    provider: deepseek-official
    model: deepseek-flash
- id: llm-deepseek
  config:
    apiKeyEnv: AGENTFLOW_DSH_API_KEY
```

### Account route (`DSH_ACCOUNT`)

- The isolated DSH profile must bind ACP provider `deepseek-account`.
- The account grant remains inside the isolated `DSH_HOME`; AgentFlow never
  reads the token.
- Admission requires an existing isolated account-state reference **and** an
  explicit human `account_login_attested` flag.
- The result is `ACCOUNT_ATTESTED_UNVERIFIED`: the local grant exists and a
  human attests sign-in, but the server account session is not independently
  proven until a model request succeeds. A paid run must therefore report the
  account path as unverified, not as provider-confirmed.

## 3. Model admission

- The shipped built-in catalog in the installed version contains
  `deepseek-flash` and `deepseek-v4-pro`.
- Phase 4A's `deepseek-v4-flash` was a profile/config value, not proof of a
  currently served model. Phase 4B does not silently keep or remap it.
- Admission uses the live ACP `session/new` configuration options:
  - the requested opaque model value must be advertised;
  - if the value encodes provider+model, both must match the approved values;
  - otherwise the model is `ADMITTED_OPAQUE` and the provider/model declaration
    remains a declared, not proven, mapping.
- `admitDshModel` returns `ADMITTED`, `ADMITTED_OPAQUE`, `NOT_ADVERTISED` or
  `PROVIDER_MODEL_MISMATCH`.
- The Phase 4B overlay selects `deepseek-flash`, and a real preflight confirmed
  the ACP session advertised exactly
  `["deepseek-official","deepseek-flash"]`.

## 4. Billing authorization

`DshBillingAuthorizationSchema` is separate from the Phase 4A live execution
authorization:

| Field | Purpose |
| --- | --- |
| `authorization_id` | Immutable paid-run approval |
| `project_id` | Exact AgentFlow project |
| `provider` / `model` / `approved_model_value` | Must match the live authorization, Agent Profile and ACP catalog |
| `credential_route` / `credential_reference` | Must match the admitted credential |
| `max_live_calls` | Durable live dispatch seats |
| `max_prompt_bytes` | Pre-send prompt bound |
| `max_provider_requests_per_prompt` | Post-execution cap check against DSH-recorded model steps |
| `max_estimated_units` | Per-invocation estimate ceiling |
| `external_account_limit_reference` | The external limit relied on because AgentFlow cannot settle DSH's provider bill |
| `budget_enforcement` / `budget_enforcement_reference` | Must be `EXTERNAL_ACCOUNT_LIMIT_ATTESTED` with a non-empty reference; paid execution is fail-closed otherwise |
| `approved_by` / `expires_at` | Human approval and hard expiry |

The guard runs inside the dispatch transaction. It rejects a missing or expired
billing authorization, wrong project/provider/model/credential, unadmitted
credential, unadmitted model, oversized prompt, unattested external budget, or
exhausted call seats. The prompt cannot leave AgentFlow without passing this
guard.

Phase 4B-LIVE verified a loopback-only local provider channel in addition to
this paid path. It proves real DSH prompt/tool/permission execution without
creating provider cost; it does not make the paid request cap enforceable
before send.

## 5. Usage and cost classes

| Class | Phase 4B source | Status |
| --- | --- | --- |
| `PROVIDER_REPORTED` | Provider response/invoice | **Not available** through ACP; not claimed |
| `DSH_RECORDED` | DSH native session log `assistant/message.data.usage` | Optional reader implemented; fields are disjoint uncached input, output, cache read, cache write and reasoning tokens |
| `ESTIMATED` | `priceUsage(snapshot, DSH_RECORDED usage)` | Allowed only with an explicit pricing snapshot; never SETTLED |
| `UNKNOWN` | No readable native log or missing pricing | Default; never replaced with zero |

Mapping from DSH token usage to AgentFlow usage:

- `inputTokens = uncachedInput + cacheRead + cacheWrite`
- `cachedTokens = cacheRead`
- `outputTokens = output`

The reader supports plaintext and Zstandard session logs. It is bounded by file
size and record count. A missing or malformed log returns `NOT_FOUND` or
`UNREADABLE`, never a zero bill.

## 6. What is proven without a paid request

Real preflight (`PHASE_4B` configuration):

- DSH 0.2.2-rc.1 booted.
- Credential route `AGENTFLOW_DSH_API_KEY` was bound to the isolated patch and
  reported `MISSING` because no key exists on this machine.
- ACP catalog admitted `deepseek-flash`.
- `DSH_PROVIDER_CALL_PATH` recorded `gateway: BYPASSED`.
- Session create/close/resume remained verified.
- No `session/prompt` was sent; no provider request and no charge occurred.

Full AgentFlow dry-runs (read-only and with a billing boundary) reached
`AGENT_EXECUTION_LIVE_VERIFIED`, created a real DSH session, closed it, and
returned `PREPARED_ONLY` with `modelCalls: 0`.

## 7. Deliberate limits

- No universal model gateway and no second Ledger.
- No automatic purchase, account creation or credential discovery.
- No automatic fallback from account route to API key.
- No SETTLED cost from DSH-recorded usage.
- No claim that `max_provider_requests_per_prompt` is enforceable before the
  prompt; it is a post-execution stop condition. If observed steps exceed it,
  the canary refuses Task acceptance.
