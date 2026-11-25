# Phase 4C-2.2 — DSH Provider Egress Gateway & Request-Level Budget Enforcement

**PHASE：4C-2.2**

**STATUS：PASS — Controlled Free-Provider Egress Scope**

> 最终问题：**AgentFlow 是否已经真正掌握 DSH 的模型调用出口，能够在每一次 Provider 请求发送之前执行预算和权限控制，并对真实调用进行可靠计量？**
>
> 回答：在 Builder 的 ModelScope OpenAI-compatible 出口上，是。真实 DSH 的每一次 Provider HTTP 请求都经过 AgentFlow Provider Egress Gateway；Gateway 在转发前完成身份、Provider/Model、请求上限、输出上限与预算 Reservation，随后才向上游发送；真实 Qwen 的 Usage 与 Ledger 可对账，UNKNOWN 不归零、不重发。未覆盖的部分（Anthropic 真实付费验证、Input Token 金额硬上限、多 Session 并发）在 J 节明确声明。

---

## A. DSH Provider Call Path（审计结论）

审计对象：真实安装的 `@deepseek-ai/dsh@0.2.2-rc.1`。

```
ACP session/prompt
  └─ dsh-agent-loop
       └─ dsh-llm-pi-ai（provider profile: baseURL / apiKeyEnv / headers / retryPolicy）
            └─ @earendil-works/pi-ai
                 └─ openai@7.19.0
                      POST {baseURL}/chat/completions
                           │
                           ▼
                AgentFlow Provider Egress Gateway (127.0.0.1)
                           │  真实 Provider Key 只在 Host/Gateway 进程
                           ▼
                https://api-inference.modelscope.cn/v1/chat/completions
```

关键事实：

| 审计项 | 结论 |
|---|---|
| baseURL 透明重定向 | 可行，无需修改 DSH 源码 |
| apiKeyEnv | DSH 只读取网关临时凭证；真实 Key 不进入 DSH 子进程 |
| headers | provider profile 支持静态 header，可注入运行关联 header |
| HTTP 路径 | OpenAI 兼容 `{baseURL}/chat/completions`；Anthropic `{baseURL}/v1/messages` |
| Streaming | SSE 原样逐块转发，工具调用与文本语义不变 |
| Usage | OpenAI chunk usage / Anthropic `message_start`+`message_delta` |
| Provider Request ID | pi-ai/DSH 不采集；ModelScope 本轮未返回 `x-request-id`，改用响应体 `chatcmpl-...` |
| SDK/pi-ai 内部重试 | 调用点显式 `maxRetries: 0`；不存在隐藏重试 |
| DSH Retry | 由 `dsh-llm-retry` 在 agent-loop 层执行；每次 retry 是新的 HTTP 请求 |
| 一次 Prompt 多请求 | 每次工具轮次都是独立 HTTP 请求，必须逐次计量 |

详见 `docs/PHASE_4C_2_2_ARCHITECTURE.md`。

## B. Gateway 架构及协议支持

实现位置：

- `src/application/providers/egress-protocol.ts`：OpenAI-compatible 与 Anthropic-compatible 协议适配、身份解析、Usage 抽取。
- `src/application/providers/egress-gateway.ts`：本机回环 Gateway、认证、绑定、Cap、Reservation、转发、结算、UNKNOWN。

复用：

| 能力 | 复用对象 |
|---|---|
| 每次请求的持久记录 | `OperationService` + `ExternalOperation`（MODEL_INVOCATION） |
| 发送前预算 | `BudgetService.reserve` + `BudgetReservation` + `BudgetLedgerEntry` |
| Usage 结算 | `BudgetService.settle` + `MODEL_USAGE_RECORD` Evidence |
| 证据 | `EvidenceService`（`PROVIDER_EGRESS_REQUEST` / `PROVIDER_EGRESS_RESULT`） |
| Prompt 锚点 | 原有 `AGENT_DISPATCH` Operation |
| 恢复 | 原有 `OperationService.recover()` 语义 |

安全设计：

- 仅绑定 `127.0.0.1` 随机端口；只接受 **POST** 且路径必须是已批准 Provider API 路径。
- 每次运行生成独立临时 Bearer 凭证，仅注入 DSH 子进程环境；真实 Provider Key 只在 Host/Gateway 进程。
- 运行关联 header `x-agentflow-egress-run` 写入 overlay，Gateway 校验。
- 上游 origin / provider / model / method / path 全部固定；客户端不能指定 URL。
- 身份来自 AgentFlow Host 撰写的 real-context envelope，并与当前 approved PlanVersion、Task、Attempt 以及正在进行的 `AGENT_DISPATCH` 交叉校验；无 envelope 时要求项目内唯一活跃 Dispatch，否则拒绝。
- 跨 Project / Task / Attempt / Session 一律 fail closed。

协议支持矩阵：

| 协议 | 状态 | 验证 |
|---|---|---|
| OpenAI-compatible Chat Completions | 支持 | **真实 ModelScope/Qwen 纵向验证** |
| Anthropic-compatible Messages | 支持 | 本地确定性上游测试（未做真实付费验证） |

## C. 每次 Provider Request 的控制证据

真实运行的请求级事实（一次正式 Task）：

| 项目 | 值 |
|---|---|
| Gateway 请求数 | **5** |
| DSH Provider HTTP 请求数 | **5**（DSH Session Log `events_with_usage = 5`） |
| 独立 Operation | 5 × `MODEL_INVOCATION`（provider `modelscope`） |
| 独立 Reservation | 5，全部 `SETTLED` |
| 每条请求的绑定 | Project / PlanVersion / Task / Attempt / Agent Session / DSH Session / Dispatch Operation / Reservation / Pricing Snapshot |
| 请求顺序 | `request_sequence` 1–5，同一 Dispatch |
| 发送前检查 | 认证 → run header → model → 身份/Plan/Attempt/Dispatch → prompt/attempt/task/run 请求上限 → output 上限 → `prepare` → `budget.reserve` → 仅成功后 `fetch` 上游 |
| 发送后 | 流式转发 → Usage/Request ID 抽取 → Operation SUCCEEDED → Settlement |
| UNKNOWN | 0 |
| 自动重发 | 0 |

证据样本（request 1）：

```
PROVIDER_EGRESS_REQUEST
  operation_id=34c94401-...  reservation_id=3bd1d2de-...
  dispatch_operation_id=78363ff5-...  agent_session_id=651dfee8-...
  dsh_session_id=9e9b1ab8-...  request_sequence=1  request_bytes=24092  max_output_tokens=1024
PROVIDER_EGRESS_RESULT
  http_status=200  provider_request_id=chatcmpl-f68d3346-...
  provider_request_id_source=RESPONSE_BODY_ID
  usage_source=PROVIDER_RESPONSE  usage_status=REPORTED
  usage={input:8026, output:398, cached:0}  settlement_status=SETTLED
```

“先检查后发送”可在 DSH 日志中反向验证：当发送前拒绝发生时，DSH 收到 `402 EGRESS_BUDGET` / `403 EGRESS_PROMPT_CAP`，上游请求计数不增加。

## D. Retry 与 UNKNOWN

真实 DSH 重试行为（本地确定性上游模拟）：

1. **TRANSPORT / 空响应触发 retry**：DSH Session Log 记录 `llm/retry`（`retry=1`、`maxRetries=1`、`policyKey` 含 `EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT`）。
2. **UNKNOWN 阻断后续请求**：首个请求失败且无 Usage → Reservation `UNKNOWN`；`unknownCostPolicy=BLOCK_NEW` 使下一次 DSH Retry 在 Gateway 发送前被 `EGRESS_BUDGET` 拒绝。上游只收到 1 次请求。
3. **Retry 独立计量**：首个响应成功并结算后，DSH 因 `EMPTY_RESPONSE` 重试；第二次 HTTP 请求创建**独立的 Operation 与 Reservation**，并独立结算（2 次请求 / 2 个 SETTLED / 2 条 SETTLE Ledger）。
4. **请求上限**：`max_provider_requests_per_prompt = 1` 时，DSH Retry 收到 `EGRESS_PROMPT_CAP`，上游请求数仍为 1，且不产生新 Operation/Reservation。
5. **发送后响应丢失**：上游在 SSE 头部后断开 → Operation `UNKNOWN`、Reservation `UNKNOWN`；Gateway 不重发，DSH 的 Retry 同样在发送前被 UNKNOWN 成本阻断。
6. **没有自动退还**：任何 UNKNOWN Reservation 都不会被置零或释放。

## E. Usage 与 Ledger 对账

真实运行对账（免费档）：

| 来源 | 请求数 | Input Tokens | Output Tokens | 备注 |
|---|---|---|---|---|
| Gateway `PROVIDER_EGRESS_RESULT` | 5 | 44,446 | 1,572 | 每请求 `PROVIDER_RESPONSE` |
| DSH Session Log | 5 (`events_with_usage`) | 44,446（含 cache 29,824） | 1,572 | `DSH_RECORDED` |
| 差异 | 0 | 0 | 0 | 完全一致 |

- Provider Request ID：ModelScope 本轮未提供 `x-request-id`；Gateway 记录响应体 completion id，`provider_request_id_source=RESPONSE_BODY_ID`。DSH Session Log 仍为 `UNAVAILABLE`。
- 结算：使用 0 边际费率 PricingSnapshot（`FREE_TIER_NO_METERED_PRICE`），5 条 Reservation 全部 SETTLED，Ledger 记录真实 Token；金额 0 是批准费率结果，**不是厂商账单**，也没有把未知费用归零。
- 两条路径严格区分：DSH Builder 的 5 次真实请求走 Gateway；PM/Planner/Reviewer 的 3 次 `MODEL_INVOCATION` 仍是本地确定性网关（fixture），不得与真实 Provider 费用混算。
- 不把 DSH Session Log 当作 Provider Bill；本轮没有为真实调用生成“厂商已结算”的声明。

## F. 真实 Qwen Canary

- Provider：ModelScope `Qwen/Qwen3.8-27B`，OpenAI-compatible。
- 真实 DSH `0.2.2-rc.1`，正式 Host（`composeRuntimeHost`，`CONTROLLED_HOST` + `AGENT_EXECUTION`，Host assembly `VERIFIED`）。
- 真实 Task：`mini-math-cli`，全新临时仓库与初始 Bug。
- 链路：Task READY → TaskContinuationDriver → Attempt → RoleInvocation → DSH Session → **Egress Gateway** → 真实 Qwen → read/edit → Permission → `src/math.ts` → Collector → 固定测试 → ResultSet → Reviewer → **原 ExecutionGate** → Task ACCEPTED → Worktree commit → Integration merge → `node --test` exit 0 → INTEGRATION_ACCEPTANCE → Milestone → Project READY_FOR_HUMAN_ACCEPTANCE。
- 结果：
  - Task `COMPLETED`，Acceptance 存在，Gate `ACCEPTED`；
  - Project `READY_FOR_HUMAN_ACCEPTANCE`，Integration `ACCEPTED`；
  - 仅 `src/math.ts` 变更，无越界文件；
  - 固定测试 `math-test-v1-<sha256>` exit 0；
  - DSH Session `CLOSED`；Writer Fence `RELEASED`；
  - 5 次真实 Provider 请求全部经 Gateway，0 UNKNOWN，0 拒绝；
  - Overlay 只包含 `AGENTFLOW_EGRESS_KEY` 与回环 baseURL，未写入真实 Key；真实 Key 只在 Host/Gateway 进程环境。

信任范围仍为 `FREE_PROVIDER_TEST`，未升级为生产信任。

## G. 负向测试

| 场景 | 验证方式 | 结果 |
|---|---|---|
| A. Request Cap 达到上限 | 真实 DSH + Gateway + 本地上游；`max_provider_requests_per_prompt=1` | DSH retry 在发送前被 `EGRESS_PROMPT_CAP` 拒绝；上游 1 次 |
| B. 预算不足 | Gateway 集成测试（rate=1000, limit=1） | `402 EGRESS_BUDGET`，上游 0 次，无 Reservation |
| C. 未批准 Model | Gateway 集成测试 | `403 EGRESS_MODEL`，上游 0 次 |
| D. 错误认证凭证 / 错误 run header | Gateway 集成测试 | `401`，上游 0 次 |
| E. 上游 429 | 真实 DSH + 本地上游 429 | 上游 1 次；Operation FAILED；Reservation UNKNOWN；无自动重发；DSH retry 被预算阻断 |
| F. 上游超时 / 连接失败 | Gateway 集成测试（连接重置） | UNKNOWN，不重发 |
| G. 发出后响应丢失 | 真实 DSH + SSE 中断 | Operation/Reservation UNKNOWN；DSH retry 被阻断 |
| H. DSH Retry | 真实 DSH + 空响应（可重试） | Retry 独立成 Operation/Reservation，独立结算 |
| I. Streaming 中断 | 真实 DSH + 上游断开 | 不破坏已发送记录；UNKNOWN 保留 |
| J. Usage 缺失 | Gateway 集成测试（200 无 usage） | Operation SUCCEEDED 但 Reservation UNKNOWN |
| K. 重复请求记录 | Gateway 集成测试（同一请求两次） | 2 个 Operation、2 个 Reservation、`request_sequence` 1/2 |
| L. Session 异常退出 | 既有 Phase 3B/4A 测试 + Gateway UNKNOWN 规则 | 终止态/Cancelled 记录，不重发 |

未做的真实现场项：真实付费 DeepSeek Anthropic 验证（本阶段明确不做）；多 Session 并发身份（本阶段 Host 单 Builder 并发）。

## H. Host / Session / Operation 兼容性

- 原 `ExecutionGate`、Repair、Collector、Reviewer、ResultSet、Integration/Milestone/Project Acceptance 全部保持原状并被真实调用。
- DSH ACP Session、工具系统、Permission、Streaming、Session close 均未重写。
- 真实运行：Session `CLOSED`；Writer Fence `RELEASED`；Integration verifier fence 按设计保持 `HELD`。
- 所有 Operation 终态（5 × modelscope SUCCEEDED + 3 × gateway fixture + 1 × AGENT_DISPATCH）；无 UNKNOWN。
- Gateway 的 Operation/Reservation 位于原有 SQLite 表；进程中断后由既有 `OperationService.recover()` 标记 UNKNOWN，不重发。
- 原有 4C-1 / 3B / 4A / 4B 测试在最终全量回归中全部通过。

## I. 测试与 Migration

- **L1**：Gateway/协议/Provider 定向测试（`egress-gateway.test.ts` 10 项 + `provider-admission`/`free-provider`/`model-gateway`）全部通过；`model-gateway` 在 4 文件并行时出现一次 loopback `TRANSPORT_UNKNOWN` 波动，单独重跑 67/67 通过。
- **L2（真实）**：ModelScope Qwen 经 Gateway 的正式 Task Acceptance PASS（约 52 s）。
- **L2（本地真实 DSH 负向）**：4 项 DSH + Gateway + 确定性上游测试全部 PASS。
- **L3**：`npm run build`、`npm run typecheck`、`npm test`（并发 4）→ **1114 / 1114 PASS**（原 1104 + 新增 10）。
- Migration 保持 `001`–`010`，未新增 011；未修改既有 Migration；未把持久状态放内存。

## J. 尚未完成的生产能力

1. Gateway 目前由运行 Host 进程启动/关闭，尚未成为 `composeRuntimeHost` 的一等选项；接口化留待下一阶段。
2. Anthropic-compatible 只完成协议适配与本地确定性测试，未做真实 DeepSeek 付费验证，不能标记为真实 Provider VERIFIED。
3. Input Token 的金额硬上限为 `NOT_ENFORCEABLE`；当前使用 1 token/byte 的保守预留，不能声称“发送前精确金额上限”。付费模式仍应保持 fail-closed。
4. 身份绑定在 envelope 缺失时退化为“项目内唯一活跃 Dispatch”；多 Builder Session 并发时该退化会 fail closed，需要下一阶段把 Dispatch 身份注入到每次请求（或 per-session 子进程）。
5. 免费档的 0 金额结算不是厂商账单；真实财务成本仍为 `UNKNOWN` 语义，只是按批准零费率记账。
6. DSH Session Log 与 Gateway Usage 的来源仍分离；本轮数值一致，但长期需要显式对账报表与差异告警。
7. 未做多 Task 真实模型交付、Night Dev、多 DSH 进程生产并行、生产 OS 隔离。
8. 临时 ModelScope Key 已在对话中出现，建议立即轮换/删除；本轮未写入源码、配置或报告。

## K. 下一阶段建议

1. 把 Egress Gateway 提升为 `composeRuntimeHost` 的一等选项，并将 run credential / run header / limits / pricing 作为 Host 配置的一部分。
2. 为付费通道实现“发送前金额上界”：基于模型 tokenizer 或 Provider count API 先计数，再 Reservation；在此之前不得声明完整金额硬上限。
3. 完成真实 DeepSeek Anthropic 付费 Canary，并验证 Anthropic Usage、cache write/read、request id 与 Ledger 对账。
4. 将 Dispatch/Session 身份注入到每次 Provider 请求（header 或 per-session 子进程），消除 envelope 缺失时的退化路径。
5. 建立 Gateway ↔ DSH Session Log 的自动对账报告（请求数、Token、重试、缺失 request id、UNKNOWN、重复记录）。
6. 扩展多 Builder Session 并发，验证每个 Session 的预算、身份与请求上限互不串用。

---

## 变更清单（Phase 4C-2.2）

**新增生产代码**

- `src/application/providers/egress-protocol.ts`
- `src/application/providers/egress-gateway.ts`

**修改生产代码**

- `src/domain/agents/provider-admission.ts`：FreeProviderProof 增加 egress 字段。
- `src/application/canary/free-provider.ts`：overlay 可指向 Egress Gateway，证明校验 gateway/credential/run header。
- `tests/fixtures/phase4c21-setup.ts`：Operation 上限提高到 30（容纳请求级 Operation）。
- `tests/fixtures/phase4c21-host-process.ts`：接入 Gateway、overlay、临时凭证、egress 记账结果。

**新增测试**

- `tests/integration/egress-gateway.test.ts`（10）
- `tests/live/phase4c22-egress-dsh.test.ts`（4，本地真实 DSH 负向/重试）
- `tests/live/phase4c22-egress-modelscope.test.ts`（1，真实 ModelScope 经 Gateway 的正式验收）

**文档**

- `docs/PHASE_4C_2_2_ARCHITECTURE.md`
- `docs/PHASE_4C_2_2_REPORT.md`
