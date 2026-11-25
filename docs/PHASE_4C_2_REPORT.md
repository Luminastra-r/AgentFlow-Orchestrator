# Phase 4C-2 report

PHASE: 4C-2 — First Real DeepSeek Model Delivery & Cost Validation

STATUS: **PARTIAL — Third-Party Free Model Integration Verified; DeepSeek Paid Canary Pending**

`LIVE_PROVIDER_CANARY_PENDING` remains for the DeepSeek paid path. No real
DeepSeek request and no paid provider cost occurred. The temporary ModelScope
Qwen endpoint was used only for module validation and produced zero cost.

## What was proven with the temporary third-party model

A temporary ModelScope OpenAI-compatible endpoint (`Qwen/Qwen3.8-27B`) was
provided for testing. The key was used only through process environment
variables and is not stored in this repository. It should be rotated/deleted
by the user.

| Probe | Result |
| --- | --- |
| Direct `POST /chat/completions` | HTTP 200, model echoed, content `OK`, usage coherent |
| `GET /models` | HTTP 200, requested model present |
| DSH pi-ai credential admission | `PRESENT`, provider route `modelscope` |
| DSH model admission | `ADMITTED`, ACP value `["modelscope","Qwen/Qwen3.8-27B"]` |
| DSH session open/close | confirmed |
| DSH read-only prompt | real Qwen analysis of the known `add()` bug; files unchanged |
| DSH controlled-write prompt | real `edit`, permission before side effect, only `src/math.ts` changed, real test passed |
| AgentFlow ModelGateway | real HTTP call, `PROVIDER_RESPONSE` usage `REPORTED`, budget settled |
| Default regression | 1098/1098 PASS |

## Real Model Execution

- Provider/Model: `modelscope` / `Qwen/Qwen3.8-27B` (OpenAI-compatible).
- DSH: `0.2.2-rc.1`; real ACP sessions; pi-ai route
  `api: openai-completions`, `baseURL: https://api-inference.modelscope.cn/v1`.
- Real chat-completion requests: **11** total during the probes
  (1 direct sanity + 3 read-only DSH + 5 controlled-write DSH + 2 gateway
  attempts). The first gateway attempt exposed a usage-parsing defect; the
  second attempt passed after the fix.
- Read-only: 3 Provider requests; `glob` + `read` tool calls; 8,033 tokens
  (`DSH_RECORDED`); 0 files changed; session closed.
- Controlled write: 5 Provider requests; `read` + one denied non-escalated
  `edit` + one approved escalated `edit` + final `read`; 15,300 tokens
  (`DSH_RECORDED`); only `src/math.ts` changed; real Node test passed; session
  closed.
- Permission ordering: `TOOL_UPDATE_BEFORE_PERMISSION`; `edit` target path was
  observed before the side effect; decision `allow_once`; no command tool was
  available in the strict patch.
- AgentFlow gateway: content `OK`, provider request id returned by ModelScope,
  usage input 53 / output 33 / total 86 / reasoning 28 / cached 0,
  `usage_source: PROVIDER_RESPONSE`, `usage_status: REPORTED`; budget settled
  271 test units and two ledger entries.
- Original Task Acceptance: **not executed with the real model**. The DSH probes
  used the real adapter directly; the original Task Gate path remains verified
  with the local deterministic provider from Phase 4C-1. This is why the phase
  is PARTIAL, not PASS.

## Cost

| Item | Result |
| --- | --- |
| Real paid DeepSeek requests | 0 |
| Real DeepSeek cost | 0 |
| Third-party endpoint | free/temporary; user-provided |
| Third-party real provider cost | 0 (free endpoint) |
| DSH usage | `DSH_RECORDED`: read-only 8,033; write 15,300 tokens |
| Provider usage | one gateway request `PROVIDER_RESPONSE` `REPORTED` |
| Provider request id | observed for the gateway request; DSH ACP native usage keeps it `UNAVAILABLE` |
| Estimated cost | gateway test price only; synthetic test pricing, not a vendor bill |
| SETTLED real bill | none; free endpoint |
| Budget | gateway reservation/settlement exercised: 271 test units, 2 ledger entries |

The ModelScope endpoint returns `prompt_tokens_details.text_tokens`, which the
gateway originally treated as an unsupported token category. That made the
usage `PARTIAL` and prevented budget settlement. The normalization now treats
`text_tokens` as informational while still treating `audio_tokens` and other
unknown token dimensions as `PARTIAL`. A dedicated test covers both cases.

## Runtime

- DSH Sessions: `CLOSED` in both probes.
- Writer Fence: the direct DSH probe is not an AgentFlow dispatch, so no
  AgentFlow Writer Fence was involved. The controlled-write probe enforced the
  target path and permission before the side effect.
- Permission: one `allow_once` for the escalated `edit`; the first non-escalated
  `edit` was denied by the DSH sandbox and caused no file change.
- UNKNOWN: none in the probes; sessions returned `COMPLETION_CLAIM`.
- Isolation: read-only standing DSH sandbox plus an approved write inside the
  temporary repository. Reads are not OS-confined; no production isolation is
  claimed. Commands, web, subagent, workflow, jobs, skill and working-directory
  tools were disabled in the probe patch.

## Verification

- `npm run build`: PASS.
- `npm run typecheck`: PASS.
- `node --test dist/tests/integration/model-gateway.test.js`: 67/67 PASS,
  including the new `text_tokens` compatibility test and the unchanged
  `audio_tokens` PARTIAL test.
- `npm test`: **1098/1098 PASS**, concurrency 4.
- Migrations `001`–`010` unchanged; no `011`.
- Phase 4C-1 real DSH opt-in suite remains separate from `npm test`.
- New third-party gateway probe is opt-in
  (`tests/live/phase4c2-thirdparty-gateway.test.ts`).

## Blocking for full 4C-2 PASS

1. No real DeepSeek credential or paid authorization; the DeepSeek canary was
   not executed.
2. The original Task Gate path was not exercised with a real model. The direct
   DSH probe proves the model/tool/permission/test chain, not the formal
   AgentFlow Task Acceptance.
3. Real provider billing reconciliation is not possible on the free endpoint.
4. DSH still has no verified pre-send hard cap on provider requests; the
   temporary endpoint is free, so this was not exercised for paid spend.
5. The temporary API key appeared in the user chat and should be rotated/deleted.

## Unresolved

- Real DeepSeek model delivery, Task Gate acceptance and paid bill.
- Real multi-Task paid delivery, multi-DSH-process parallelism, Night Dev,
  long-running unattended operation.
- Production OS-level read/write isolation and human identity authentication.

## Artifacts

- `docs/PHASE_4C_2_CANARY_STARTUP.md`
- `docs/THIRD_PARTY_OPENAI_COMPATIBLE_SETUP.md`
- `.test-data/phase4c2/modelscope-preflight-result.json`
- `.test-data/phase4c2/modelscope-ro-result.json`
- `.test-data/phase4c2/modelscope-rw-result.json`
- `.test-data/phase4c2/modelscope-gateway-result.json`
- `.test-data/phase4c2/acp-modelscope.patch.yml` (no credential value)
- `.test-data/phase4c2/modelscope-dsh-probe.mjs`
- `tests/live/phase4c2-thirdparty-gateway.test.ts`

The temporary key is not stored in any artifact. Remove it from the shell and
rotate it at ModelScope.
