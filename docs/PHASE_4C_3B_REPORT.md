# Phase 4C-3B — Real-Model Planning, Parallel Delivery & Evidence-Driven Repair

**PHASE：4C-3B**

**STATUS：PASS — Phase 4C-3B, Real-Model Planning & Controlled Multi-Process Delivery**

> 核心问题：**AgentFlow 是否已经具备从自然语言需求到真实模型规划、获批执行、协同开发、故障修复和正式验收的高质量自主交付能力？**
>
> 回答：在本阶段受控范围内，是。真实 ModelScope Qwen 从 12 条自然语言需求出发，自主提出 **3 个交付型 Task**（2/1/2 个源文件），确定性校验 0 违规、0 警告、需求覆盖 12/12；经 1 次受信人工批准后，一次 Project Start 自动完成 3 个真实 Task，全部 **首次通过** 原 Task Gate，Git Integration 与 Project 验收达到 `READY_FOR_HUMAN_ACCEPTANCE`。全程 **0 次 PM/Planner 重复规划、0 次修复、0 个 UNKNOWN、3 个 Session 无重建、27 次 Provider 请求**。受控真实 DSH 双进程测试另行证明并发身份隔离（2 并发、7 个 DSH 进程、12 次请求、0 串账）；真实 ModelScope 免费额度下模型请求保持串行，未宣称真实模型并行。
>
> 未做同需求的历史对照实验，因此不声称任何百分比效率提升；下文只报告可复核的事实。

---

## A. 真实模型 Plan Proposal

- 调用：ModelScope `Qwen/Qwen3.8-27B`，通过受控 Provider 调用（流式，避免长请求被上游断开）。规划发生在 PlanVersion 之前，尚无 Task/Attempt，因此未经过 ModelGateway 的 Operation 账本；本次调用的 Provider、模型、Usage 来源与 Token 数记录在 `plan-proposal` Command Receipt 中。
- 结果：**1 次 Planner 调用、0 次修订**。
- Token：Input **6,677** / Output **19,188** / Cached **5,760**，`usage_source = PROVIDER_RESPONSE`。
- 12/12 条需求全部覆盖，0 条未覆盖，0 条重复；确定性审查 **0 violations / 0 warnings**。
- 模型提出的 3 个 Task：

| Task | 交付能力 | 文件范围 | 依赖 | 检查数 |
|---|---|---|---|---|
| `model-store` | 标签模型 + 损坏安全的 JSON 持久化 | `src/model.ts`、`src/store.ts` | — | 1 |
| `command-tags` | 标签规范化、按标签/状态组合筛选 | `src/commands.ts` | `model-store` | 2 |
| `export-cli` | 不覆盖既有文件的 JSON 导出 + CLI 暴露 | `src/export.ts`、`src/cli.ts` | `model-store`、`command-tags` | 2 |

- Proposal 只生成 **DRAFT** Receipt（`approvalStatus = DRAFT_REQUIRES_TRUSTED_APPROVAL`），不会自动创建/批准/激活 PlanVersion。

## B. Plan Granularity 及批准记录

- 复用 `reviewPlanGranularity`，并增加确定性的 scope 审查：路径必须属于批准写入范围、检查必须来自批准清单且每个检查只归属一个 Task、需求必须精确覆盖、`expectedOutputs` 不得重叠。
- 新增执行边界 `maxExpectedOutputsPerTask`（本阶段设为 2）：Task 在一个有界 Builder 会话内完成；超过时要求 Planner 按模块/验收边界再拆。这不是业务硬上限，而是避免“单 Task 写 3 个文件却在中途耗尽模型 turn 预算”的工程约束。
- 真实提案 3 个 Task、0 机械步骤、0 重叠交付物、0 依赖环；依赖为真实实现依赖，不是人为串行。
- 批准边界：
  - `plan-proposal` Receipt（模型自报，不可信）；
  - `plan-approval` Receipt（`humanIntervention: true`，actor `phase4c3b-test-operator`）；
  - `assertPlanProposalApproved` 校验 proposalId + proposalHash；
  - 之后才使用原有 `core.approveVersion(..., 'human:<approvalId>')` 与 `activateVersion`。
- 未批准 Proposal 无法激活；单元测试覆盖伪造批准与过期 Hash。

## C. per-session DSH 进程与 Gateway 身份

- 新增 `SessionProcessAdapter`：每个 ACP Session 启动一个受管 DSH 子进程；复用现有 `DeepSeekHarnessAdapter`、`AgentOrchestrator`、Session 生命周期与 Gateway Credential Registry，没有第二套 Worker Registry 或任务队列。
- 每个 Session 创建时由 Host 的 `egress.issueCredential({project, planVersion, task, attempt, generation})` 签发专属凭证；Session 确认关闭时立即撤销该 Attempt 凭证。
- 真实运行事实：
  - 3 个 Builder Session，3 个独立 DSH 子进程，全部 `CLOSED`；
  - `issued_credentials = 0`（运行结束无活跃凭证）；
  - 27 次 Provider 请求按 Task 精确分为 **9 / 9 / 9**；
  - Session 关闭后旧凭证不可再用。
- 受控真实 DSH 并发测试（Batch B）：
  - 3 个 Task，**7 个 DSH 进程**（1 个 bootstrap + 6 个 Session 进程）；
  - 6 个 Session 全部关闭，6 个不同 ACP 身份；
  - 2 个 Worker 同时活跃（Builder Provider 请求区间重叠，`maxConcurrency = 2`）；
  - 3 个独立 Worktree；12 次 Gateway 请求，每 Task **4 / 4 / 4**；
  - 0 拒绝、0 UNKNOWN、0 串账；关闭后 `issued_credentials = 0`。
- 观察到的低效：受控测试使用历史 `PER_TASK` 规划模式时，每个 Task 产生 **2 个 Session**（一个预创建、一个实际调用），3 个 Task 共 6 个；质量优先的 `APPROVED_PLAN_REUSE` 真实运行是 **1 Task = 1 Session**。这是下一阶段应消除的 Session 重复。

## D. 实际并发能力与 Provider 约束

- **真实 ModelScope Qwen**：免费额度按单并发使用，真实运行 `maxConcurrentTasks = 1`；3 个 Task 按 DAG 串行，模型请求串行。没有为了展示并发而强制拆分或违规并发。
- **受控本地 Provider + 真实 DSH 子进程**：2 个独立 Worker 并行验证通过，凭证、Provider Request、Worktree、Evidence 互不串用。
- 标签：
  - `REAL_DSH_MULTI_PROCESS_VERIFIED`（受控本地 Provider）；
  - `REAL_MODEL_PARALLEL_NOT_VERIFIED`；
  - `PROVIDER_QUOTA_RESPECTED`（真实运行串行）。

## E. 真实模型软件功能交付

需求：在 4C-3A 已通过的 `mini-task-cli` 基线上增加标签、按标签筛选、JSON 导出、导出安全（不覆盖、不读损坏数据）、CLI 暴露，且不回归。

真实链路：一次 `continuation.start()` → 3 个 Attempt → Planner 批准的 Task → 真实 DSH ACP Session → 真实 Qwen → Host Egress Gateway → ModelScope → `read`/`write`/`edit` → Host Permission `allow_once` → Authorized Collector → 固定哈希受保护测试 → ResultSet → Reviewer → 原 ExecutionGate → Worktree commit → Git Integration。

| Task | 请求 | Input | Output | Cached | 耗时 | 修改文件 |
|---|---|---|---|---|---|---|
| `model-store` | 9 | 178,401 | 13,342 | 138,752 | 4m40.5s | `src/model.ts`、`src/store.ts` |
| `command-tags` | 9 | 138,425 | 7,529 | 107,904 | 2m28.6s | `src/commands.ts` |
| `export-cli` | 9 | 155,550 | 9,197 | 120,576 | 3m26.0s | `src/export.ts`、`src/cli.ts` |
| 合计 | 27 | 472,376 | 30,068 | 367,232 | 10m36.3s | 5 文件 |

- 每个 Task 的 Gateway Usage 与对应 DSH Session Log **逐项一致**（Input/Output/Cached）。
- 5 个受保护测试文件全部通过：store 4/4、commands 3/3、cli 2/2、tags 2/2、export 3/3。
- 越界写入：0；`ARTIFACT_COLLECTION_ERROR`：0。
- 权限：5 次写类决策（3×write、2×edit），全部 `allow_once`，全部 `TOOL_UPDATE_BEFORE_PERMISSION`，路径均在批准范围。
- 3 个 Session 全部关闭；3 个 Worktree 各自的 diff 仅包含批准文件。
- 集成树包含 `src/{model,store,commands,export,cli}.ts`；受保护测试保持字节不变。

## F. 定向修复与无进展检测

- **最终被接受的运行**：3 个 Task 全部 **FIRST_PASS_ACCEPTED**，0 次修复，0 次 Gate 拒绝。因此按规格如实标记 **`REAL_MODEL_REPAIR_NOT_OBSERVED`**（不伪造真实修复成功）。
- **真实模型诊断性观察（未计为 Accepted）**：开发期的真实运行中，Qwen 首次提交遗漏 `src/commands.ts`，固定检查以 `NOT_IMPLEMENTED_TAGS` 明确失败；系统记录 `REPAIR_DIRECTIVE`（失败检查、失败断言、允许写范围、不可修改条件）并由模型继续修改。该运行因 Host 验收映射缺陷被中止，未作为真实修复成功计入最终结果。
- **受控修复验证** `CONTROLLED_REPAIR_PROTOCOL_VERIFIED`：
  - C2：一次具体拒绝 → 一条失败证据驱动的修复 → 原 Task Gate ACCEPTED；
  - C1：相同失败签名 + 源文件未变化 → `AUTONOMY_NO_PROGRESS` + Human Action Request（`DIAGNOSE_OR_REPLAN`）+ Task BLOCKED，而不是再次发送相同 Prompt；修复额度尚未耗尽即停止。
- **无进展检测（真实模型触发）**：另一次真实运行中，重复出现相同 `Output count does not match contract` 且交付物未变化，触发 `AUTONOMY_NO_PROGRESS` 与人工升级。需要如实说明：该次重复的根因是 Host 的 `inputManifest` 映射缺陷，而不是模型反复写错；它证明真实模型运行中的确定性无进展检测会介入并停止相同循环，但不作为模型修复质量的正向证据。
- 修复指令与进度记录全部复用现有 `TEST_REPORT`、`REVIEW_REPORT`、`AUTONOMY_REPAIR`、`REPAIR_DIRECTIVE`、`Context Package`，没有第二套修复数据库。

## G. Task / Integration / Project Acceptance

- Task Gate：3/3 `ACCEPTED`，每 Task 首次提交即通过；预检 `MANUAL_REVIEW_REQUIRED` 只是执行前快照。
- Worktree：3 个 Task 各自 commit 成功；Integration 合并 3 个分支。
- Integration：`ACCEPTED`，head/tree 固定；合并树运行 5 个受保护测试全部通过。
- Formal：`project-suite-v1` 在集成树重新执行受保护套件通过；3 个 Task 里程碑 + `INTEGRATION` 全部通过。
- Project：`READY_FOR_HUMAN_ACCEPTANCE`。
- 信任范围仍为 `FREE_PROVIDER_TEST`，未升级为生产信任，未伪造人工最终验收。

## H. 请求数、Token 及上下文效率

- 规划：1 次模型调用，0 修订，Input 6,677 / Output 19,188 / Cached 5,760。
- 执行：27 次 Provider 请求（每 Accepted Task 9 次），Input 472,376 / Output 30,068 / Cached 367,232。
- 每 Accepted Task 平均：9 请求、Input 157,459、Output 10,023、Cached 122,411。
- Gateway：0 拒绝、0 UNKNOWN、27/27 `PROVIDER_RESPONSE` + `SETTLED`；Provider Request ID 来源 `RESPONSE_BODY_ID`。
- Ledger：60 条；实体 Session：3 个；Session 重建：0。
- 工具事件：102 条（51 in-progress、48 completed、3 failed）；3 次失败未导致 Task 失败。
- 规划：`planReuses = 3`、`planningPasses = 0`、`pmInvocations = 0`、`plannerInvocations = 0`。
- 上下文：Task 内持续 Session；未重复装配完整历史；修复轮次 0，因此无 Re-review 成本。

## I. 无效调用和返工情况

最终被接受的运行：0 次修复、0 次无进展、0 个 UNKNOWN、0 个采集错误、0 次 Planner 重规划。

开发期真实浪费（属于 Host/夹具缺陷，不是模型循环）：

1. 首轮真实执行中 4096 的单 turn 输出预算不足：Qwen 把预算耗在推理和读文件，`turn/end = max-tokens`，未写文件；提升到 **16384** 并加入执行指令后正常。
2. Task 合同错误地把 `expectedOutputCount` 设为全局 5，导致只写 2 个文件的 Task 被判 `Output count does not match contract`。
3. `inputManifest` 只有 1 条，多文件 Task 的第 2 个文件采集失败（`ARTIFACT_COLLECTION_ERROR`）。
4. `inputManifest.id` 使用了非法字符，PlanVersion 校验失败。
5. 规划模型在免费档上推理很重（单次 Proposal Output 约 19k tokens），每次规划约 6–7 分钟；这不是无效循环，但应纳入成本观察。

以上问题均已修正为确定性规则，而不是通过降低测试标准或跳过 Gate 解决。

## J. L1 / L2 / L3 与 Migration

- **L1（定向）**：37 项全部通过
  - Gateway/凭证/协议/MONITOR_ONLY：13
  - Task 颗粒度与 planning 默认值：5
  - Planner Proposal/scope/approval：5
  - Progress Evaluation：6
  - Session Process Adapter：1
  - 修复证据与无进展（C1/C2）：2
  - Plan bridge（DRAFT→批准→PlanVersion）：1
  - 3B2 并行 + 3B3 修复回归：4
- **L2（真实/受控）**
  - 一次真实 ModelScope Qwen 规划 + 真实 DSH 多 Task 交付：**PASS**（17m07s，含规划）。
  - 一次受控真实 DSH 双 Worker 并发：**PASS**（3 Task、7 进程、6 Session、12 请求、并发 2、0 串账）。
  - 一次确定性修复路径 + 一次无进展路径：**PASS**。
- **L3（全量）**：`npm run build`、`npm run typecheck` 通过；`npm test`（并发 4）**1137 / 1137 PASS**（原 1122 + 新增 15）。
  - 过程记录：第一次全量回归为 1135/1137，两个失败是无关的本地 loopback `TRANSPORT_UNKNOWN`（five-edge / model-metering），两个文件单独重跑 64/64 通过；第二次 1136/1137，失败来自新增 C1 夹具的 Reviewer 选择竞态（`REVIEW_TARGET`），修正为按修复链深度选择最新 ResultSet，并连续 3 轮 5/5 稳定；第三次全量 **1137/1137**。没有通过降低断言或跳过 Gate 来换取通过。
- Migration：`001`–`010` 不变，无新增 Migration；受保护测试 Hash 未修改。

## K. 尚未完成的真实生产能力

1. **真实模型并行未验证**：免费 ModelScope 串行；并发身份正确性由受控真实 DSH 测试证明，但没有真实模型并行交付。
2. **Plan Proposal 未走 ModelGateway 账本**：规划发生在 Attempt 之前，当前使用受控 Provider 直连并把 Usage 记录在 Proposal Receipt；尚未进入 Operation/Reservation。
3. **真实模型修复未在 Accepted 运行中出现**：最终运行是 FIRST_PASS；受控修复协议已验证，真实修复只有诊断性观察。
4. **PER_TASK 兼容模式存在 Session 重复**：受控测试 3 Task 产生 6 个 Session；`APPROVED_PLAN_REUSE` 为 3 个。
5. **DSH turn 预算仍是模型侧硬约束**：16384 输出上限与本阶段 ≤2 文件/Task 的边界共同避免中途 max-tokens；更根本的方案是检测 `max_tokens` 后在同一 Session 自动续跑。
6. **Input Token 金额上界仍为 `NOT_ENFORCEABLE`**；免费档 0 金额不是厂商账单。
7. **未做**：真实付费 DeepSeek Canary、生产 OS 隔离、多日无人值守、Web Dashboard、自动 Prompt 优化。

## L. 下一阶段建议

1. 消除 PER_TASK 模式的 Session 重复，统一为“一 Task 一 Session”。
2. 在 DSH `stopReason = max_tokens` 时由 Builder 在同一 Session 自动续跑（带“继续、不要重来”的确定性提示），而不是依赖更大的输出上限。
3. 为规划建立受控的 Project-level Attempt/Operation，使真实 Planner 调用进入现有 Budget/Ledger 与 Usage 对账。
4. 免费 Provider 允许并发时，开启 2 个真实模型 Worker，直接复用本阶段的 per-session 进程与凭证。
5. 用同一需求的历史对照运行评估颗粒度收益，再讨论百分比；当前只保留事实指标。
6. 保持 1137 项回归、Migration 001–010 与受保护 Hash 约束。

---

## 变更清单

**生产代码**

- `src/application/autonomy/plan-proposal.ts`（新增）：真实模型 Proposal 契约、Prompt、解析、scope 审查、有界修订、DRAFT Receipt、受信批准与绑定校验。
- `src/application/autonomy/planning.ts`：`maxExpectedOutputsPerTask` 执行边界。
- `src/application/autonomy/progress.ts`（新增）：失败签名、进度评估、`AUTONOMY_PROGRESS` / `AUTONOMY_NO_PROGRESS`。
- `src/application/autonomy/continuation.ts`：Session scope 传递、进度评估、`REPAIR_DIRECTIVE` 失败证据、无进展人工升级。
- `src/application/roles/invocation.ts`：Builder `execution_directive`；Session 创建携带 Attempt scope。
- `src/infrastructure/adapters/deepseek-harness/session-process-adapter.ts`（新增）：一 Session 一 DSH 子进程、per-session 凭证、事件转发与权限策略传播。
- `src/ports/agent-adapter.ts`、`src/application/agents/orchestrator.ts`：可选 `AgentSessionScope`。
- `src/application/providers/egress-gateway.ts`：接受 `x-api-key` 凭证、可选 run header、拒绝原因诊断、状态字段。
- `src/application/canary/free-provider.ts`、`local-provider.ts`：可控输出上限与 loopback overlay 支持。
- `src/application/roles/result-sets.ts`：允许多轮 PM 授权的修复 ResultSet（次数仍由 RepairLedger 限制）。

**测试**

- `tests/unit/plan-proposal.test.ts`（5）、`progress-evaluation.test.ts`（6）、`session-process-adapter.test.ts`（1）
- `tests/integration/phase4c3b-progress.test.ts`（2）、`phase4c3b-plan-bridge.test.ts`（1）
- `tests/fixtures/phase4c3b-setup.ts`、`phase4c3b-host-process` 复用 `phase4c3a-host-process.ts`（新增 `workerMode`）
- `tests/live/phase4c3b-dsh-workers.test.ts`（opt-in）、`phase4c3b-planning-delivery.test.ts`（opt-in）
- 原有 1122 项保持通过。

**文档**

- `docs/PHASE_4C_3B_REPORT.md`（本文件）。
