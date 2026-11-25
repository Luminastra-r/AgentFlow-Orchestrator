# Third-party OpenAI-compatible provider setup

This project has two model paths:

```text
DSH Builder (real tool execution)
  ACP session -> DSH llm-pi-ai route -> OpenAI-compatible endpoint

AgentFlow roles (PM / Planner / Reviewer)
  RoleInvocation -> ModelGateway -> HttpModelProvider -> OpenAI-compatible endpoint
```

The DSH path is the one that can read/write files and execute a real software
Task. The AgentFlow path is the model gateway used by orchestration roles.

## 1. Values to prepare

Do not put the key in this file or in chat. Prepare:

| Value | Example | Meaning |
| --- | --- | --- |
| `THIRD_PARTY_BASE_URL` | `https://api.example.com/v1` | OpenAI-compatible root, usually ending in `/v1` |
| `THIRD_PARTY_MODEL_ID` | `vendor-model-id` | Exact model id the vendor expects |
| `THIRD_PARTY_API_KEY_ENV` | `THIRD_PARTY_API_KEY` | Environment variable name, not the key value |
| `THIRD_PARTY_DISPLAY_NAME` | `Third Party` | Label only |

The model must accept OpenAI Chat Completions:
`POST {baseURL}/chat/completions` with `Authorization: Bearer <key>`.

## 2. DSH Builder route (OpenAI-compatible)

Create a project-local patch, for example
`.test-data/phase4c2/acp-thirdparty.patch.yml`:

```yaml
- id: acp
  config:
    provider: thirdparty
    model: REPLACE_MODEL_ID

- id: llm-pi-ai
  config:
    providers:
      thirdparty:
        displayName: REPLACE_DISPLAY_NAME
        apiKeyEnv: THIRD_PARTY_API_KEY
        api: openai-completions
        baseURL: REPLACE_BASE_URL
        models:
          - id: REPLACE_MODEL_ID
            name: REPLACE_DISPLAY_NAME
            contextWindow: 131072
            maxTokens: 1024
            input: [text]
            reasoningEfforts: false
        retryPolicy:
          mode: normal
          maxRetries: 0
        compat:
          maxTokensField: max_tokens
          supportsStore: false
          supportsStrictMode: false
          supportsUsageInStreaming: true

# Keep the first test scope narrow.
- id: tool-web
  disabled: true
- id: tool-subagent
  disabled: true
- id: tool-subagent-fork
  disabled: true
- id: tool-subagent-control
  disabled: true
- id: tool-workflow
  disabled: true
- id: tool-pwsh
  disabled: true
- id: tool-bash
  disabled: true
- id: tool-jobs
  disabled: true
- id: jobs
  disabled: true
- id: tool-skill
  disabled: true
- id: tool-working-directory
  disabled: true
```

Notes:

- `provider` and `model` in the ACP row become the opaque ACP value
  `["thirdparty","REPLACE_MODEL_ID"]`.
- Keep `api: openai-completions` for `/chat/completions`.
- If the vendor uses `max_completion_tokens` instead of `max_tokens`, change
  `compat.maxTokensField`.
- `maxTokens` is the model's output capability; the DSH pi-ai route does not
  provide a proven per-request output cap. Treat request-count and cost caps as
  post-execution checks unless the vendor account has its own hard limit.
- `reasoningEfforts: false` declares a non-reasoning model. For a reasoning
  vendor, omit this field or map its levels explicitly.
- The patch disables shell, web, subagent and workflow tools so the first test
  only exercises read/write. AgentFlow runs the repository test outside DSH.

## 3. Credential environment

Use a new variable name; do not reuse `AGENTFLOW_DSH_API_KEY` for a different
vendor:

```powershell
$env:THIRD_PARTY_API_KEY = Read-Host "Paste the third-party API key, then press Enter"
```

Verify without printing the value:

```powershell
if ([string]::IsNullOrWhiteSpace($env:THIRD_PARTY_API_KEY)) {
  "MISSING"
} else {
  "SET, length=$($env:THIRD_PARTY_API_KEY.Length)"
}
```

The DSH child process receives this variable only through the declared
`apiKeyEnv` reference. The key is never written to the patch, config, evidence
or logs.

## 4. DSH canary configuration

The canary config must agree on the same three identities:

```json
{
  "runtime": {
    "patchPath": "<absolute path to acp-thirdparty.patch.yml>",
    "permissionMode": "read-only"
  },
  "model": {
    "provider": "thirdparty",
    "model": "REPLACE_MODEL_ID",
    "opaque": "[\"thirdparty\",\"REPLACE_MODEL_ID\"]"
  },
  "credential": {
    "route": "API_KEY_ENV",
    "reference": "THIRD_PARTY_API_KEY",
    "account_login_attested": false
  },
  "authorization": {
    "approved_provider": "thirdparty",
    "approved_model": "REPLACE_MODEL_ID",
    "approved_model_value": "[\"thirdparty\",\"REPLACE_MODEL_ID\"]"
  },
  "billing": {
    "provider": "thirdparty",
    "model": "REPLACE_MODEL_ID",
    "approved_model_value": "[\"thirdparty\",\"REPLACE_MODEL_ID\"]",
    "credential_route": "API_KEY_ENV",
    "credential_reference": "THIRD_PARTY_API_KEY",
    "budget_enforcement": "EXTERNAL_ACCOUNT_LIMIT_ATTESTED",
    "budget_enforcement_reference": "<attested hard-limit reference>"
  }
}
```

The existing `DshBillingAuthorization` and `DshLiveDispatchGuard` are provider
agnostic; they only require the provider/model/opaque value, the credential
reference, the caps and the external limit attestation to agree.

The credential admission now reads the selected `llm-pi-ai` provider route's
`apiKeyEnv`; it no longer assumes `llm-deepseek`. The new unit test covers this.

## 5. AgentFlow role gateway

For PM / Planner / Reviewer, compose an `HttpModelProvider`:

```ts
const provider = new HttpModelProvider({
  id: 'thirdparty',
  kind: 'compatible',
  base_url: 'https://api.example.com/v1',
  protocol: 'chat-completions',
  secret_ref: 'THIRD_PARTY_API_KEY',
  capabilities: { streaming: true, streaming_usage: true, json_object: true, reasoning: false },
}, reference => process.env[reference]);
```

Register a model profile:

```ts
{
  model_profile_id: 'thirdparty-model',
  provider_id: 'thirdparty',
  display_name: 'Third Party',
  model_alias: 'REPLACE_MODEL_ID',
  provider_model_id: 'REPLACE_MODEL_ID',
  api_protocol: 'chat-completions',
  capabilities: { streaming: true, streaming_usage: true, json_object: true, reasoning: false },
  pricing_profile_id: 'thirdparty-price',
  enabled: true,
  quality_rank: 0,
  timeout_policy: { max_ms: 60000 },
  retry_policy: { max_attempts: 1 }
}
```

Route the role contracts to `thirdparty-model`. If the same host also runs a
real DSH Builder, keep a separate model profile for the Builder whose
`provider_model_id` is the exact ACP opaque value, and keep the Agent Profile
`defaultModel` equal to that value. The existing role check compares them.

## 6. Compatibility checks that matter

- The response must return `model` exactly equal to the requested model id.
  AgentFlow's `HttpModelProvider` rejects a mismatched model; many gateways echo
  the requested id, some return a display name. Check this first.
- Usage must include coherent `prompt_tokens`, `completion_tokens` and
  `total_tokens` (`total = prompt + completion`). If the vendor omits or
  redefines these, usage becomes `PARTIAL` and the budget may block.
- The endpoint must accept `Authorization: Bearer <key>`. For an Anthropic
  `x-api-key` endpoint use `api: anthropic-messages` in DSH instead; AgentFlow's
  own gateway does not support that protocol.
- The response `max_tokens` field name may differ; use `compat.maxTokensField`.
- If the vendor's model listing is unavailable, keep the explicit `models`
  entry. The custom route may ask `GET {baseURL}/models` during discovery; a
  failure there should not be treated as model admission.

## 7. Suggested first test order

1. Set `THIRD_PARTY_API_KEY`.
2. Fill the DSH patch and run a no-prompt canary dry-run (no chat request).
3. Confirm the ACP model value is `["thirdparty","REPLACE_MODEL_ID"]` and the
   credential admission is `PRESENT`.
4. Only after the user explicitly authorizes paid inference, run the read-only
   canary first, then the controlled repair canary.

Do not send the third-party key in chat. If it is exposed, rotate it at the
vendor.
