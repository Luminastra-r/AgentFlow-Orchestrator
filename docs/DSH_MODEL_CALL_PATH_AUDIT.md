# DSH source audit — 2026-11-03

Fixed commit `ce7073d51254c26cd63b22a60835b8f948deb447`, source 0.2.2-alpha.2, ACP SDK 1.4.0. Source-only inspection; no DSH application installed or started. Download evidence `.test-data/phase02c/`, file names encode repository paths with `__`.

## Protocol decision

Route A selected. `packages/llm/llm-pi-ai/src/config.ts:PiAiProviderProfile` declares `providers.<route>.api`, `baseURL`, `models`, `apiKeyEnv`, `headers`, `compat`, `retryPolicy`. `catalog.ts` declares `openai-completions`, `maxTokensField`, thinking formats and modality. `adapter.ts:streamWithSnapshot` invokes `snapshot.models.streamSimple` with the selected model; `profileOptions` explicitly sets **maxRetries:0**. Provider-level retry is owned by DSH agent recovery, not an invisible pi-ai retry. Models/profile may select distinct protocols through distinct routes. Custom request headers exist; attribution reserves names and credential references are resolved per request.

`pnpm-lock.yaml` locks **@earendil-works/pi-ai 1.3.0 plus a patch**, hash `4e1c90fd00aea42989664504668633033c1962e53c07860901edb4f72d843765`. The actual patch removes incremental tool-argument reparsing and preserves Gemini tool thought signatures. Testing an unpatched version alone is insufficient. Package metadata only says ^1.3.0.

Native `llm-deepseek/src/adapter.ts:generate` POSTs `/messages`, with `anthropic-version:2023-06-01`; `serialize.ts` writes system/messages/tools/thinking and tool content, `translate.ts` consumes message_start/content_block_start/content_block_delta/content_block_stop/message_delta/message_stop. This is Messages vocabulary with DeepSeek extensions, not Chat. Route A avoids speculative conversion; unsupported Messages endpoint must reject explicitly.

## Call-path matrix

| Entry / source function | Provider and protocol | Unified seam / custom endpoint | Proxy capture | Status |
| --- | --- | --- | --- | --- |
| Main agent request; LlmService.prepareCall/stream in llm/src/index.ts | resolved agent route | adapterCall.stream; configurable endpoint | yes if route is approved Chat | SUPPORTED, source |
| Tool loop next model turn | same request seam, another request | same route unless changed | independent operation | SUPPORTED, source inference |
| In-process spawn/fork; subagent/src/child-agent.ts parentAgentOptionsForDelegation | parent route or explicit child override | same Agent/LLM seam | yes only if child override approved | PARTIAL |
| Compaction / automatic summary; compaction-basic/src/summarizer.ts summarizeWithLlm | configured summarizationProvider/model, latest request, or agent options | ctx.llm.stream, purpose=compaction, sessionId | yes if summary override approved | SUPPORTED, source |
| Session title; session-title-llm/src/index.ts | independent configured/inherited auxiliary model | ctx.llm.prepareCall then call.stream | yes if title route approved | PARTIAL |
| Retry; llm-retry/src/index.ts apply | provider-specific retry policy; normal or unbounded | agent recovery schedules a new request | each actual POST must have a new Operation | PARTIAL; unbounded policies must be rejected by preflight |
| Session resume | persisted session/request route; resume alone is not new inference | subsequent requests use selected adapter | request identity must not be inferred from resume | PARTIAL |
| ACP / DSH-SDK subprocess subagents; subagent-acp, subagent-dsh-sdk | child process has separate configuration | not proven to inherit proxy or credentials | cannot guarantee | UNKNOWN; preflight refuses |
| Claude Code / Codex / OAR subprocess backends | independent product/provider | outside parent LLM seam | bypass possible | UNSUPPORTED by this metering deployment |
| Third-party extensions / unknown background plugins | arbitrary | cannot prove complete inventory from a partial plugin set | unknown | UNKNOWN; preflight refuses |

```mermaid
flowchart LR
  Main[Main / tools] --> Seam[LlmService]
  Child[In-process child] --> Seam
  Summary[Compaction / summary] --> Seam
  Title[Title helper] --> Seam
  Retry[DSH recovery retry] --> Seam
  Seam --> Pi[pi-ai route]
  Pi --> Proxy[Credential-bound Chat Proxy]
  Proxy --> Gateway[Existing ModelGateway]
  Gateway --> Provider[Provider Adapter]
  Provider --> Ledger[Usage Evidence / existing Budget Ledger]
  External[External subagent / arbitrary plugin] -. unproven bypass .-> Outside[Independent network]
```

Usage: `llm-pi-ai/src/stream.ts:mapUsage` retains input/output/total/cacheRead/cacheWrite; reasoning is already in output. It is transformed Usage, not byte-for-byte native payload. Capture native Usage at the proxy/provider boundary. Raw provider request IDs are not guaranteed to reach ACP or every Harness StreamChunk; gateway must persist HTTP x-request-id and completion IDs independently.

Fixed sources: [config](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-pi-ai/src/config.ts), [adapter](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-pi-ai/src/adapter.ts), [lock](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/pnpm-lock.yaml), [patch](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/patches/%40earendil-works__pi-ai%401.3.0.patch). Other source paths in this matrix resolve relative to that same commit. None of these conclusions is a real runtime coverage result.

Main-loop cross-check: [core/agent-loop/src/agent.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/core/agent-loop/src/agent.ts), ReactLoopAgent.prepareRequest uses loopCtx.llm.prepareCall; step consumes preparedCall.stream or loopCtx.llm.stream. Its agent/request-error waterfall can return retry and continue the request loop; tool execution returns to a subsequent step. buildRequest explicitly carries sessionId. This confirms the main/tool/recovery seam rather than inferring it from README. Experimental all-prompts title source has now also been inspected as described below. Its full scheduler and arbitrary plugin additions remain unverified at runtime; no global coverage claim is made.

## Additional fixed-source cross-check

The complete archive download ended prematurely and has no valid ZIP central directory. Neither `source.zip` nor `source-verified.zip` is treated as a complete repository or an exhaustive scan. Audit conclusions use individually readable fixed-commit source files instead. Four additional files were fetched directly from raw.githubusercontent.com at this commit during revalidation; their SHA-256 records are in `.test-data/phase02c/revalidation-source-manifest.json`. No downloaded Harness module was executed.

| Additional entry | Source and seam | Endpoint / retry / capture assessment | Capability |
| --- | --- | --- | --- |
| First-prompt title | `packages/session/session-title-first-prompt-llm/src/index.ts:apply`, `generate` → `executeSessionTitleLlm` | explicit provider/model controls → shared `ctx.llm.prepareCall`; captures only approved Chat routes | PARTIAL: source confirmed, full plugin scheduler unexecuted |
| Experimental all-prompts title | `packages/experimental/session-title-all-prompts-llm/src/index.ts:apply`, `generate` → same executor | independent title strategy uses shared LLM entry; must inventory its route even when main route is approved | PARTIAL: source confirmed, runtime unverified |
| Experimental OAR child | `packages/experimental/subagent-oar/src/run.ts:startOarRun` → `spec.runtime.installation`, `spec.runtime.session`, then native session turn | separately selected runtime and scrubbed/explicit environment; does not prove parent Gateway inheritance; preflight rejects external backend | UNSUPPORTED by this deployment |
| Native Messages file recovery retry | `packages/llm/llm-deepseek/src/adapter.ts:request` loop, `RequestFiles`, `files.retry` | files preparation can fall back to inline data; a file error can cause another Messages POST. SDK maxRetries=0 on the pi-ai route does not disable this other adapter's loop | UNSUPPORTED on Chat-only deployment; reject Messages route rather than claim capture |

Native Messages is a DeepSeek-specific subset/extension of Anthropic Messages, as defined by `llm-deepseek/src/wire-types.ts:WireRequest/WireBlock`, not an OpenAI Chat dialect. Request fields are `model`, `stream:true`, `max_tokens`, `messages`, optional `system`, required `thinking`, optional `output_config.effort`, `temperature`, `stop_sequences`, and tools with `input_schema`/optional deferred loading. Content includes text, inline/file images, thinking with optional signature, tool_use/tool_result and tool_addition/tool_removal references; serialize applies ordered system updates. These fields must not simply be sent to Chat.

`translate.ts:translate` consumes message/block start, delta, stop and terminal message events, retains thinking signatures for replay, checks tool block completion and emits final usage. `updateUsage` handles input/output/cache-read/cache-write counters; total calculation includes the cache buckets according to that adapter's semantics. This is distinct from the Chat cached-input subset used by our current ledger normalization. Route A avoids falsely translating those cache semantics or file references. It does not claim Messages compatibility.

Source references for this extension: [wire types](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-deepseek/src/wire-types.ts), [all-prompts title](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/experimental/session-title-all-prompts-llm/src/index.ts), [OAR runner](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/experimental/subagent-oar/src/run.ts).
