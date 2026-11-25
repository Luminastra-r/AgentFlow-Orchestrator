# Phase 4C-2.2 — DSH Provider Egress Gateway 架构审计（ADR）

状态：Phase A 完成（审计与设计），实现与验证见 `docs/PHASE_4C_2_2_REPORT.md`。

审计对象：`.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh@0.2.2-rc.1` 及其依赖。

---

## 1. 现状调用图（审计事实）

```
AgentFlow Host
  └─ DeepSeekHarnessAdapter (ACP)
       └─ DSH 0.2.2-rc.1 子进程
            └─ @deepseek-ai/dsh-llm-pi-ai / dsh-llm-deepseek
                 └─ @earendil-works/pi-ai
                      ├─ openai-completions：openai@7.19.0 SDK
                      │    POST {baseURL}/chat/completions
                      └─ anthropic-messages：Anthropic SDK
                           POST {baseURL}/v1/messages
                                │
                                ▼
                          External Provider
```

关键结论（逐项回答 Phase A 问题）：

| 审计项 | 事实 | 结论 |
|---|---|---|
| pi-ai Provider HTTP 路径 | `openai-completions.js` 使用 `new OpenAI({ baseURL: model.baseUrl, apiKey, defaultHeaders })`，调用 `chat.completions.create` | 可通过 `baseURL` 重定向 |
| ModelScope OpenAI-compatible | provider profile 支持 `baseURL`、`apiKeyEnv`、`models`、`compat`、`headers`；路径为 `{baseURL}/chat/completions` | 透明代理可行 |
| DeepSeek Anthropic-compatible | `dsh-llm-deepseek` 支持自定义 `baseURL`（Messages root），路径为 `{baseURL}/v1/messages`；`x-api-key`/`Authorization` 由凭证注入 | 透明代理可行（协议未真实验证） |
| baseURL 重定向 | pi-ai profile 的 `baseURL` 直接进入 OpenAI/Anthropic SDK；DSH 不改写 | 无需修改 DSH 源码 |
| apiKeyEnv 注入 | `apiKeyEnv` 是 credential-ref，由 DSH 进程环境读取；OpenAI SDK 发送 `Authorization: Bearer <key>`；Anthropic SDK 发送 `x-api-key` | DSH 只持有网关临时凭证 |
| Header 注入 | provider profile 支持 `headers: Record<string,string>`，与 `model.headers` 合并进 SDK `defaultHeaders` | 可注入运行关联 header |
| Streaming / SSE | `stream: true`，`stream_options.include_usage`（`supportsUsageInStreaming !== false`）；原始 SSE 由 SDK 解析 | 代理可逐块转发，不改变语义 |
| Usage 格式 | OpenAI chunk `usage`；Anthropic `message_start` / `message_delta` usage；pi-ai 映射为 input/output/total | 代理可直接从 SSE 抽取 |
| Provider Request ID | OpenAI 路径未由 pi-ai 捕获；上游响应头 `x-request-id` 可达；ModelScope 实测返回该头；DSH Session Log 不记录 request id | 网关采集；不可得时明确记 UNAVAILABLE |
| DSH retryPolicy | `llm-pi-ai` 删除 provider 级 maxRetries；由 `dsh-llm-retry` 在 agent-loop 层执行，每次 retry 是一次新的 HTTP 请求 | 每次 retry 可被网关独立计数 |
| SDK/pi-ai 内部 retry | OpenAI SDK 调用点显式 `maxRetries: 0`，`retryProviderRequest` 默认 0；Anthropic 路径同样 `maxRetries: 0` | 不存在隐藏重试；重试来源明确 |
| 一次 Prompt 多次请求 | 每次工具调用后的后续模型轮次都是独立 HTTP 请求 | 请求级计量必须逐次执行 |

## 2. 拟采用架构

```
Host process
  ├─ ProviderEgressGateway (127.0.0.1:<随机端口>, 仅 POST 已批准路径)
  │    ├─ 临时运行凭证（Authorization Bearer，仅注入 DSH env）
  │    ├─ 运行关联 header（x-agentflow-egress-run，写入 overlay headers）
  │    ├─ 身份解析：AgentFlow envelope identity → Task/Attempt/Plan/Dispatch 校验
  │    ├─ Provider/Model/Method/Path 准入
  │    ├─ 请求级 Cap + OperationService.prepare + BudgetService.reserve（发送前）
  │    ├─ 真实 Key 只在本进程：转发到批准的上游 origin
  │    ├─ SSE 原样逐块转发；旁路抽取 usage / x-request-id
  │    └─ OperationService.dispatch → SUCCEEDED/FAILED/UNKNOWN + 结算/UNKNOWN
  └─ DSH child
       └─ overlay: baseURL = gateway, apiKeyEnv = 网关临时凭证, headers = run token
```

复用关系：

- `OperationService` + `ExternalOperation`：每次 Provider HTTP 请求一条持久记录（MODEL_INVOCATION）。
- `BudgetService` + `BudgetReservation` + `BudgetLedgerEntry`：发送前 Reservation，响应后 Settlement 或 UNKNOWN。
- `EvidenceService`：`MODEL_INVOCATION_RECORD`、`MODEL_USAGE_RECORD`、`PROVIDER_EGRESS_RECORD`。
- `PricingSnapshot`：本轮使用免费档 0 边际费率快照，货币结算为 0，但 Token 与 Usage 来源保持真实。
- `AgentOrchestrator` 的 AGENT_DISPATCH Operation：作为“Prompt 正在进行”的持久锚点。
- DSH Session Log Reader：事后对账，不参与实时预算。

## 3. 请求级预算模型

计量单位区分：

| 单位 | 载体 |
|---|---|
| Agent Dispatch | `AGENT_DISPATCH` ExternalOperation |
| DSH Prompt | 一次 `session/prompt`，对应一个 AGENT_DISPATCH |
| Provider HTTP Request | 一条 `PROVIDER_EGRESS` ExternalOperation |
| DSH Retry | 新的 Provider HTTP Request（新的 Operation） |
| 工具调用后的后续模型请求 | 新的 Provider HTTP Request |

限额与执行时机：

| 限额 | 时机 | 说明 |
|---|---|---|
| `max_provider_requests_per_prompt` | PRE_SEND_ENFORCED | 按 dispatchOperationId 计数 |
| `max_provider_requests_per_attempt/task/run` | PRE_SEND_ENFORCED | 按持久 Operation 计数 |
| `max_output_tokens_per_request` | PRE_SEND_ENFORCED | 读取请求 `max_tokens`/`max_completion_tokens` |
| `max_total_tokens_per_task` | POST_EXECUTION_BOUNDED | 依据已结算 Token 拒绝下一次请求；无法阻止当前请求的既有用量 |
| `max_estimated_cost_per_task` | POST_EXECUTION_BOUNDED | 同上；免费档金额为 0 |
| `max_total_estimated_cost_per_run` | POST_EXECUTION_BOUNDED | 同上 |
| Input Token 精确上限 | NOT_ENFORCEABLE | 无 tokenizer；使用保守字节上界估算预留 |

保守预留：以请求体字节数作为输入 Token 上界（1 token/byte），输出按请求声明的 `max_tokens`；付费模式下该估算必须通过预算账户检查。免费档价格为 0，预留金额为 0，但请求计数与 Token 上限仍逐次执行。

## 4. 协议支持矩阵

| 协议 | 实现 | 验证级别 |
|---|---|---|
| OpenAI-compatible Chat Completions（ModelScope/Qwen） | 是 | 真实 Provider 纵向验证 |
| Anthropic-compatible Messages | 是（同一代理骨架 + usage 抽取） | 本地确定性上游测试；未做真实 DeepSeek 付费验证 |

## 5. 身份与安全

- 网关仅绑定 `127.0.0.1`，随机端口，不监听外部接口。
- 每次 Host 运行生成独立临时 Bearer 凭证；仅注入 DSH 子进程环境。
- 真实 Provider Key 只存在于 Host/网关进程环境。
- 网关只允许一个已批准 upstream origin、一个已批准 HTTP 方法/路径、一个已批准 provider/model。
- 请求身份来源优先级：
  1. AgentFlow real-context envelope 中的 `identity`（Host 撰写，模型不可改写）；
  2. 若 envelope 因上下文压缩丢失，则要求项目内**唯一**处于 `DISPATCHING` 的 AGENT_DISPATCH；多于一个则拒绝（fail closed）。
- 身份必须与当前 approved PlanVersion、Task、Attempt、Dispatch 一致；跨 Project/Task/Attempt 一律拒绝。
- 网关不透传客户端 `Authorization`、cookie 或任意 URL；上游 URL 固定，客户端无法指定。

## 6. 风险与限制

1. **Provider Request ID**：上游未返回 `x-request-id` 时只能记 UNAVAILABLE；DSH Session Log 不提供 request id。
2. **Usage 差异**：DSH Session Log 与网关 SSE usage 可能因重试、缺失 assistant message 而不同；两者并列记录，不互相覆盖。
3. **免费档费用**：免费额度没有厂商账单。本轮只记录真实请求量与 Token，金额按 0 边际费率结算，报告明确标注“非厂商账单”。
4. **上下文压缩**：若 envelope 被压缩，身份绑定退化为“唯一活跃 Dispatch”；该退化在报告中如实声明。
5. **并发 Session**：多 Session 并发时 envelope 必须存在；本阶段 Host 单 Task、builder 并发为 1。
6. **Anthropic 未真实验证**：仅完成协议适配与本地确定性测试，不标记为真实 Provider VERIFIED。
7. **DSH 内部隐藏重试**：审计确认 SDK/pi-ai 默认 0 重试；若未来 DSH 版本改变默认值，网关仍能按请求计数，但报告需重新审计。
8. **非 Builder 角色**：本阶段网关只接管 Builder 的 Provider 出口；PM/Planner/Reviewer 仍走 ModelGateway。

## 7. 明确不支持

- 不修改 DSH 源码。
- 不代理任意第三方 URL、不提供通用正向代理。
- 不在发送前精确计算 Input Token 的金额硬上限。
- 不把 DSH Session Log 直接当作 Provider Bill。
- 不把 `FREE_PROVIDER_TEST` 升级为生产信任。
- 不重建 ModelGateway / Budget / Ledger / 调度器。

## 8. 实测补充（Phase 4C-2.2 运行事实）

1. **DSH Retry 真实存在**：真实 DSH 在收到 `TRANSPORT` / 空响应时记录 `llm/retry`，`maxRetries` 来自 overlay 的 provider `retryPolicy`。默认 `retryableCodes` 包含 `EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`。
2. **UNKNOWN 阻断重试**：首个请求失败且无 Usage 时，Reservation 进入 `UNKNOWN`；在 `unknownCostPolicy=BLOCK_NEW` 账户下，下一次 DSH Retry 在 Gateway 发送前被 `EGRESS_BUDGET` 拒绝。这证明 UNKNOWN 不会被自动归零或盲目重发。
3. **Retry 独立计量**：当首个响应成功并完成结算（例如空响应 `EMPTY_RESPONSE` 触发 DSH retry），第二个 HTTP 请求创建独立的 Operation 与 Reservation，并独立结算。
4. **Provider Request ID 来源**：ModelScope 本轮未返回 `x-request-id`；Gateway 从响应体 `chatcmpl-...` 的 completion id 取得标识，并记录 `provider_request_id_source=RESPONSE_BODY_ID`。DSH Session Log 不记录该标识。
5. **真实对账**：本轮 5 次 Gateway 请求 ↔ DSH Session Log 5 条 assistant usage 记录；Gateway 汇总 input 44,446 / output 1,572，DSH 汇总 input 44,446（含 cache 29,824）/ output 1,572，数量与 Token 完全一致。
6. **免费档结算**：使用 0 边际费率 PricingSnapshot（`FREE_TIER_NO_METERED_PRICE`）完成 Token 结算；金额为 0 是批准费率的结果，不是厂商账单，也不是把未知费用归零。
7. **网关生命周期**：本阶段由运行 Host 进程启动/关闭；尚未作为 `composeRuntimeHost` 的一等选项。DSH ACP、Session、工具、Permission 均由原有实现保持不变。
8. **恢复**：Gateway 的 Operation 与 Reservation 复用既有 `OperationService.recover()` 语义；进程中断的 `DISPATCHING` 请求会被标记 `UNKNOWN`，不会自动重发（与 Phase 3B 恢复测试一致）。

