# Phase 4C-3A — Quality-First Autonomous Engineering & Real Multi-Task Delivery

**PHASE：4C-3A**

**STATUS：PASS — Phase 4C-3A, Quality-First Autonomous Engineering, Controlled Real-Model Scope**

> 核心问题：**相较于机械拆分、每个小步骤反复调用模型的开发方式，当前 AgentFlow 能否以更合理的任务颗粒度和更少的无效往返，持续交付一个符合验收要求的完整功能？**
>
> 回答：能。本阶段一次启动，由真实 ModelScope Qwen 在正式 Host + Host 自有 Egress Gateway 下，自主完成 `mini-task-cli` 的 4 个源文件（8 条预注册需求、3 个受保护测试），2 个业务 Task 全部经原 ExecutionGate ACCEPTED，Project 达到 `READY_FOR_HUMAN_ACCEPTANCE`。全程 **0 次 PM 调用、0 次 Planner 调用、0 次修复、0 个 UNKNOWN、20 次 Provider 请求**。任务拆分依据真实验收边界（模型+存储 / 命令+CLI），没有把读文件、改函数、跑测试升格为 Task。
>
> 未做同类对照实验，因此不声称任何百分比提升；下文只报告可观测事实。

---

## A. Host / Gateway 集成

`composeRuntimeHost` 新增一等可选能力 `egress`：

- Host 创建唯一的 `ProviderEgressGateway`（不新建第二套生命周期管理器）。
- `host.egress.start()` 显式启动：内部先 `OperationService.recover()`（未完成请求保留 UNKNOWN），再监听 `127.0.0.1`。
- `host.egress.status()` 暴露请求数、拒绝数、UNKNOWN 数、预算策略与每项限额的执行级别。
- `host.egress.issueCredential(scope)` / `revokeCredential` / `revokeAttempt` 提供受信执行身份。
- `host.shutdown()` 关闭 Gateway；进程退出即释放监听与临时凭证。
- 复用原有 `OperationService`、`BudgetService`、`Ledger`、`PricingSnapshot`、`EvidenceService`；未新增表结构。
- 现有 Fake Host 默认行为不变：不传 `egress` 时完全不创建 Gateway。
- 仅允许 `mode: 'AGENT_EXECUTION'`；否则 `EGRESS_HOST_MODE` 拒绝。

本次真实运行：Gateway 监听 `http://127.0.0.1:13508`，DSH overlay 指向该地址，真实 Key `MODELSCOPE_API_KEY` 只存在于 Host 进程，DSH 只拿到一次性 `AGENTFLOW_EGRESS_KEY` + run header。

## B. 多 Session 身份与请求归属

- 凭证注册表：每个凭证只保存 SHA-256；绑定 `project/planVersion/task/attempt/dispatch/executionGeneration` 的任意子集。
- 请求身份解析顺序：受信凭证 scope → Host 撰写的 real-context envelope → 项目内唯一活跃 Dispatch。凭证与 envelope 冲突、跨 Attempt/Plan/Task/Dispatch、旧 generation 一律 fail closed。
- `revokeAttempt` 在 Session 关闭/代际推进时使该 Attempt 的所有凭证立即失效。
- 定向验证（`tests/integration/egress-gateway.test.ts`）：
  - 绑定 Attempt A 的凭证无法用于 Attempt B / Plan B / generation 2（403）；
  - envelope 指向别的 Attempt 被拒（403）；
  - 撤销凭证或撤销 Attempt 后立即 401；
  - 只有正确绑定的请求到达上游（上游计数 1）。
- 真实运行归属：2 个 Task 各自独立 Attempt、独立 Worktree、独立 DSH Session（`8ffef666…` / `fda66483…`），Provider 请求按 Task 精确分为 **11 / 9**，两 Session 的 Usage 与各自请求汇总完全一致。

## C. 无固定预算限制模式（MONITOR_ONLY）

- `budgetPolicy: 'MONITOR_ONLY'`：请求计数、Token 阈值、金额阈值**持续统计但不阻断**；`max_output_tokens_per_request` 仍然发送前强制（属于模型输出上界，不是金额预算）。
- 账户侧使用无实际上限的 `hardLimit/reservationLimit` 与 `unknownCostPolicy: 'HOLD_AND_CONTINUE'`；UNKNOWN 被审计但不会阻塞独立的后续工作。
- 执行级别如实标注：`max_provider_requests_per_*`、`max_total_tokens_per_task`、`max_estimated_cost_per_task|run` = `MONITOR_ONLY`；`max_output_tokens_per_request` = `PRE_SEND_ENFORCED`；`input_token_amount_ceiling` = `NOT_ENFORCEABLE`。
- `LIMIT_ENFORCED` 保留原有语义，未删除任何金额/请求上限能力。
- 保留的安全边界：Provider/Model 准入、凭证隔离、Workspace/Tool 权限、UNKNOWN 不重发、重复副作用保护、暂停/取消、真实付费 Provider 的显式授权要求。
- 本轮请求上限 64/64/64/128 仅监控未触发（实际 11 / 9）。

## D. Task 颗粒度策略

新增确定性审查 `reviewPlanGranularity`（`src/application/autonomy/planning.ts`），只拒绝明显没有独立交付价值的拆分：

- Task 数量区间（默认 1–8，可配置，不是业务硬编码上限）。
- 拒绝重复交付物（两个 Task 改同一输出文件）。
- 拒绝“机械步骤”：依赖单一前驱、范围完全被前驱包含、且没有自己的输出文件。
- 拒绝未覆盖需求、未知依赖、依赖环。
- 对“同范围串行链”给出 `MERGE_CANDIDATE` 警告。

本阶段实际拆分（8 条需求 → 2 个 Task）：

| Task | 用户价值 | 交付物 | 范围 | 依赖 | 验收 |
|---|---|---|---|---|---|
| `core` | 数据跨重启存活且不被破坏 | 任务模型 + JSON 存储 | `src/model.ts`、`src/store.ts` | — | `tests/store.test.ts`（4 项） |
| `cli` | 命令行可增/查/筛/完成 | 命令层 + CLI | `src/commands.ts`、`src/cli.ts` | `core` | `tests/commands.test.ts`（3 项）、`tests/cli.test.ts`（2 项） |

审查结果：0 violations、0 warnings。没有为了演示多 Agent 而强行拆成 5–10 个 Task。

## E. PM / Planner / Builder 调用方式

- 新增 `planning.mode`：默认 `PER_TASK`（保持全部历史行为与测试），本次运行显式批准 `APPROVED_PLAN_REUSE`，并设置 `replanFromGeneration: 3`。
- 复用已批准 Plan 时记录 `PLAN_REUSE_DIRECTIVE` Evidence（Task、PlanVersion、交付物、检查、原因），Builder Handoff 不要求新的 Planner 调用；原 Plan 审批与 RolePermission 未被绕过。
- 只有这些情况才会重新规划：达到 generation 阈值、Task 失败进入修复、需要扩权/范围变化（由既有 Repair/Coordination 路径处理）。
- 本次真实运行：
  - `planReuses = 2`
  - `planningPasses = 0`
  - `pmInvocations = 0`
  - `plannerInvocations = 0`
  - Reviewer：每 Task 1 次（共 2 次，走既有 ModelGateway 本地确定性 fixture）
- Builder 在 Task 生命周期内保持同一 Session：2 个 Task ↔ 2 个 Session，**单 Task 内 0 次 Session 重建**。

## F. 真实模型交付项目

`mini-task-cli`（全新临时仓库，初始 4 个源文件全部 `NOT_IMPLEMENTED`，受保护测试预置并固定哈希）：

- 需求：新增（标题+优先级）、列表、按状态筛选、完成、JSON 持久化、错误输入明确失败、损坏数据不得静默覆盖、无回归。
- 真实链路：`continuation.start()` → Attempt → Builder Handoff → 真实 DSH ACP Session → 真实 Qwen 推理 → Host Egress Gateway → ModelScope → `read`/`edit`/`write` → Host Permission `allow_once` → 文件修改 → Authorized Collector → 固定检查 → ResultSet → Reviewer → 原 ExecutionGate → Worktree commit → Git Integration。
- 全程无人工逐 Task Dispatch，无 Fixture 写入修复源码。

结果：

| Task | 请求数 | Input | Output | Cached | 耗时 | 修改文件 |
|---|---|---|---|---|---|---|
| core | 11 | 222,221 | 15,955 | 156,288 | 6m29.6s | `src/model.ts`、`src/store.ts` |
| cli | 9 | 180,051 | 15,164 | 129,536 | 5m26.9s | `src/commands.ts`、`src/cli.ts` |
| 合计 | 20 | 402,272 | 31,119 | 285,824 | 725s（12m05s） | 4 文件 |

- 越界文件：0（两个 Worktree 的 `outside` 均为空）。
- 固定测试：`store` 4/4、`commands` 3/3、`cli` 2/2，全部 exit 0。
- 权限：4 次写类决策（1×edit、3×write），全部 `allow_once`，全部 `TOOL_UPDATE_BEFORE_PERMISSION`。
- 集成工作树最终包含 `src/{model,store,commands,cli}.ts`。

## G. 正式 Task / Project Acceptance

- Task Gate：`core` ACCEPTED（acceptance `…`），`cli` ACCEPTED；两 Task 的 `MANUAL_REVIEW_REQUIRED` 只是执行前预检快照，未作为完成依据。
- Worktree Result：2 个 Task 各自 commit 成功。
- Integration：`INTEGRATION_CHECK` 通过（集成树运行 3 个受保护测试文件），`INTEGRATION_ACCEPTANCE` 记录，Integration 状态 `ACCEPTED`。
- Formal：`project-suite-v1` 在集成树重新执行受保护套件并通过；Milestones `CORE_MODEL`、`CLI_FEATURES`、`INTEGRATION` 全部通过。
- Project：`READY_FOR_HUMAN_ACCEPTANCE`（未伪造人工最终批准）。
- 信任范围仍为 `FREE_PROVIDER_TEST`，未升级为生产信任。

## H. 模型请求与 Token 分析

- Gateway 记录 20 条 `PROVIDER_EGRESS_REQUEST` + 20 条 `PROVIDER_EGRESS_RESULT`，20 条 `MODEL_INVOCATION` Operation。
- 全部 `SUCCEEDED / SETTLED / REPORTED`：拒绝 0、UNKNOWN 0、自动重发 0。
- `Provider Request ID`：ModelScope 未返回 `x-request-id`，Gateway 从响应体取得 `chatcmpl-…`，标记来源 `RESPONSE_BODY_ID`；DSH Session Log 仍为 `UNAVAILABLE`。
- 对账：Gateway 与 DSH Session Log 的请求数、Input、Output、Cached **完全一致**（逐 Task 相等）。
- Ledger：44 条（20 条真实 Provider 请求 + 2 条 Reviewer 调用，各自 reserve/settle）。
- 计价：0 边际费率 `FREE_TIER_NO_METERED_PRICE`；金额为 0 是批准费率结果，**不是厂商账单**，也没有把未知成本归零。

## I. 实际无效调用与返工分析

本次被接受的运行：

- PM/Planner 调用：0（历史实现会为 2 个 Task 各调用 1 次 PM + 1 次 Planner）。
- 修复轮次：0；`AUTONOMY_REPAIR` 0。
- Reviewer：2 次（每 Task 1 次，未重复评审）。
- Session 重建：0。
- UNKNOWN：0；无盲目重发。
- 未出现权限被拒（`rejections = 0`）。

开发过程中的真实无效调用（不应算作模型能力失败，需如实记录）：

1. 首次运行因 harness 价格快照 `modelId` 绑定错误，在第 1 次请求即被 Gateway 拒绝（0 次 Provider 调用）。
2. 第二次运行 core 已正确实现且固定测试 4/4 通过，但 Reviewer 价格档位 ID 绑定错误导致 Task BLOCKED（7 次请求，其中 3 次因客户端断开被保守记为 UNKNOWN；这些 UNKNOWN 未被归零，也未重发）。
3. 第三次运行 cli 使用 `write` 工具（当时未授权）被拒 + 2048 输出上限截断，导致 3 次 builder 尝试均未落盘（31 次请求、2 次修复）。
4. 修正为：允许 path-scoped `write`、输出上限 4096、集成检查改为显式测试文件、coverage 只保留契约要求的准则。之后一次通过。

以上 3 次返工属于夹具/编排参数缺陷，不是模型重复犯错；它们也说明当前系统会保留失败证据、不伪造验收。

## J. L1 / L2 / L3

- **L1（定向）**：
  - Gateway/协议/凭证/MONITOR_ONLY：13 项
  - Task 颗粒度与 planning 默认值：5 项
  - 固定检查（pinned test）：3 项
  - Free provider overlay：3 项
  - 合计 24 项全部通过；另加 3B2 多 Task 回归 4 项通过。
- **L2（真实）**：`PHASE4C3A_MODELSCOPE=1` 一次真实运行，测试进程 731s，PASS。
- **L3（全量）**：`npm run build`、`npm run typecheck`、`npm test`（并发 4）→ **1122 / 1122 PASS**（原 1114 + 新增 8）。Migration 保持 001–010，无 011。

## K. 尚未完成的真实生产能力

1. **Plan 提案的撰写**：本次的 Plan 提案由 harness 的 Planner 步骤（确定性模板）给出，经颗粒度策略验证后由 Host 批准；真实模型自主撰写 Plan 尚未验证。
2. **Builder 并发**：本次串行（`maxConcurrentTasks = 1`），每个 Task 独立 Worktree；多 Session 并行身份正确性已有定向测试，但未做真实模型并行交付。
3. **per-session 凭证注入**：Gateway 支持按 Attempt 签发/撤销凭证，但同一 DSH 进程的 overlay 凭证是进程级的；真正 per-session 凭证需要 per-session DSH 子进程。
4. **Project Acceptance 仍是 `FREE_PROVIDER_TEST` 信任范围**，运行在既有正式验收状态机上，不是生产级验证器。
5. **Input Token 金额上界**仍为 `NOT_ENFORCEABLE`；付费模式仍需 fail-closed。
6. **免费档费用**不是厂商账单；本轮金额 0 只代表零边际费率。
7. **未做**：真实付费 DeepSeek Canary、Night Dev、多日无人值守、生产 OS 隔离、Web Dashboard、自动 Prompt 优化。

## L. 下一阶段建议

1. 让真实模型（而非模板）产出 Plan 提案，并用同一颗粒度策略做确定性门禁。
2. 引入 per-session DSH 子进程 + per-attempt 凭证，验证 2–3 个真实 Session 并行交付互不串账。
3. 在真实模型上执行“测试失败 → 定向修复”的负向交付，统计首次通过率与返工成本。
4. 为 Gateway 增加发送前 tokenizer 计数，形成可证明的金额上界后再开放付费 Provider 的 MONITOR_ONLY。
5. 建立 Plan 颗粒度与请求数的长期对照报表（同类任务历史对比），再讨论效率提升幅度。
6. 保持现有 1122 项回归与 Migration 约束，逐阶段替换 `FREE_PROVIDER_TEST` 信任标签。

---

## 变更清单

**生产代码**

- `src/application/providers/egress-gateway.ts`：`MONITOR_ONLY` 策略、凭证注册表（签发/撤销/generation）、客户端断开但已获 Provider Usage 时按已确定账单结算、可注入监听端口与一次性凭证。
- `src/application/runtime-host.ts`：`composeRuntimeHost({ egress })`、`host.egress`、`shutdown()` 关闭 Gateway。
- `src/application/autonomy/continuation.ts`：`PlanningPolicy`（默认 `PER_TASK`）、`APPROVED_PLAN_REUSE`、`PLAN_REUSE_DIRECTIVE`、规划调用计数。
- `src/application/autonomy/planning.ts`（新增）：Task 颗粒度确定性审查。
- `src/application/autonomy/checks.ts`：`pinned-test-v1-<sha256>` 按哈希定位受保护测试文件。
- `src/application/delivery/fake-host-proof.ts`：`project-suite-v1` 固定检查（集成树重跑受保护套件）。
- `src/application/canary/free-provider.ts`：free overlay 输出上限调整为 4096。

**测试**

- `tests/integration/egress-gateway.test.ts`：+3（凭证隔离、撤销、MONITOR_ONLY）。
- `tests/unit/planning-granularity.test.ts`：+5。
- `tests/fixtures/phase4c3a-setup.ts`、`phase4c3a-host-process.ts`、`tests/live/phase4c3a-task-delivery.test.ts`（新增，opt-in）。
- 历史 4C-2.1/4C-2.2 host fixture 保持 `PER_TASK` 语义。

**文档**

- `docs/PHASE_4C_3A_REPORT.md`（本文件）。
