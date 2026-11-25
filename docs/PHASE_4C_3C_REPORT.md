# Phase 4C-3C — Execution Continuity & Engineering Efficiency Closure

PHASE：4C-3C
STATUS：PASS — Execution Continuity & Engineering Efficiency Closure, Controlled Real-Model Scope
基线：Phase 4C-3B PASS（1137/1137）
本阶段最终全量：**1142/1142 PASS**（新增 5 项，原 1137 项全部保留）

本阶段在真实 DSH 0.2.2-rc.1、真实 ModelScope Qwen、真实 Git Worktree / Integration / Task Gate 上验证：

- 一个 Task 的 Builder 只创建一个 DSH Session；`max_tokens` 结束后在同一可信 Session 内合法续跑。
- Task 不再因输出文件数量被机械拆分；一个 Task 可跨多轮修改多个文件并由原 Gate 验收。
- 真实 Planner 调用进入 Project 级 `external_operations` / `budget_reservations` / `budget_ledger_entries`，不伪造 Task 或 Attempt。
- 跨进程、跨价格窗口的 Task 接续继续通过。
- 真实 Qwen 完成一次 2 Task、5 文件的正式功能交付，Integration 与 Project 达到 `READY_FOR_HUMAN_ACCEPTANCE`。

---

## A. Session Reuse

### 实现

- Builder Session Key 固定为 `auto/builder-session/<attemptId>`；`RoleInvocationService` 在 preflight 与 `createSession` 中优先复用同一 Attempt 的 OPEN Session。
- Session 复用是显式 opt-in：只有 `AgentOrchestrator.enableSessionReuse()`（由 `composeRuntimeHost` 在启用自动续跑时调用）才切换到 Attempt 固定键；未启用的历史调用方仍使用 invocation-key 幂等 Session，避免改变既有语义。
- `AgentOrchestrator` 新增 `enableSessionReuse()` / `keepOpenAfterSuccess`：dispatch 成功后不再自动关闭 Session；Session 在 Task 终态、收集前统一关闭一次，满足 Gate 的 quiescence 要求。
- `prepareDispatchIn` 允许同一 Session 的连续 dispatch，但仍拒绝：
  - 上一 Operation 未终态（`UNKNOWN_PROMPT`）；
  - Session 绑定到其他 Attempt（`SESSION_ALREADY_BOUND`）。
- Repair 使用独立 invocation-key Session，避免污染 Builder 主 Session。

### 证据

- `tests/integration/phase3b2b-parallel.test.ts`：3 个 Task 恰好 3 个 `auto/builder-session/*` Session，每个 Session 都有实际 dispatch，最终全部 CLOSED。
- C2 真实 Qwen：2 个 Task、2 个 Attempt、2 个 Builder Session（1.0 Session/Task），0 次 Session 重建，全部 CLOSED。
- C1 受控真实 DSH：1 个 Task、1 个 Session、2 次 dispatch 共享同一 Session，最终 CLOSED。

结论：PER_TASK 模式下不再产生“规划装配一个、执行再一个”的无用 Builder Session。

---

## B. max_tokens Continuation

### 审计结论（DSH 0.2.2-rc.1 ACP）

- `session/prompt` 的终止以 `stopReason` 返回：`end_turn` / `max_tokens` / `max_turn_requests` / `refusal` / `cancelled`。
- DSH 将 provider 的 `stop_reason: max_tokens` 映射为 ACP `max_tokens`（`dsh-acp` 中 `max-tokens -> max_tokens`）。
- `max_tokens` 只表示本轮输出被模型上限截断，不代表 Task 完成；Session 与 DSH 进程保持存活，可以继续接收同一 Session 的下一轮 prompt。
- AgentFlow 的 DSH 适配器把 `max_tokens` 记录为 `COMPLETION_CLAIM`（不是 FAILED/UNKNOWN），终止原因写入 dispatch summary：`ACP stop reason: max_tokens; business completion not implied`。

### 实现

`TaskContinuationDriver` 在 Builder 交付后：

1. 确认 Operation 为 `SUCCEEDED`、dispatch 为 `SETTLED`；
2. 只对 `max_tokens` / `max_turn_requests` 触发续跑；`end_turn`、`refusal`、`cancelled` 由原 Gate 或 Recovery 处理；
3. 若当前 Task 的固定检查已经可执行且通过，直接结束，不再续跑；
4. `assertContinuationSafe` 检查同一 Attempt / Execution Generation / PlanVersion / Workspace / Session，且无未结算外部操作、未被暂停；
5. 记录 `CONTINUATION_DIRECTIVE` Evidence：原始目标、已完成产物及哈希、缺失输出、必要检查、禁止重复副作用；
6. 在同一 Session 发送 Continuation Prompt（新 Handoff、新 Invocation、新 AGENT_DISPATCH Operation）；
7. 每轮独立计量 Usage；已结算的 provider 请求不重复结算；
8. 以“终止原因 + 源码摘要”作为停滞签名；相同签名连续无进展达到 `maxStalledContinuations`（默认 2）时记录 `AUTONOMY_CONTINUATION_STALLED` 并升级人工，而不是无限重试；
9. 继续使用原 ExecutionGate 判定成功。

无进展判断仍基于重复错误签名、相同源码 Hash、重复失败工具与验收条件无改善；不以 Turn 数作为终止条件。

### 安全边界（不盲目续跑）

以下情况不会续跑：UNKNOWN 结果、未结算工具操作、Session 身份/工作区不一致、PlanVersion 变化、Execution Generation 变化、权限被撤销、用户暂停、Task 已验收完成。遇到这些情况走既有 Recovery / Human Action，不重发原 Prompt。

### 证据

- `tests/live/phase4c3c-max-tokens-continuation.test.ts`（真实 DSH + 本地受控 Provider）：
  - 第一个 Prompt 确定性返回 `stop_reason: max_tokens`，未写任何文件；
  - 同一 Session 自动发起 Continuation；
  - 受控 Provider 请求序列严格为 `truncated → read → edit → final`，没有重复 `read/edit`；
  - 仅 1 个 Session、2 个 dispatch；
  - `runStatus.continuation = { rounds: 1, stalled: 0, lastStopReason: 'end_turn' }`；
  - Worktree 仅修改 `src/math.ts`；
  - 原 Task Gate `ACCEPTED`，Project `READY_FOR_HUMAN_ACCEPTANCE`。
- `tests/integration/phase4c3c-continuation.test.ts`：fake ACP peer 的快速回归，验证 `CONTINUATION_DIRECTIVE` 内容、2 次同 Session dispatch、0 repair、Gate ACCEPTED。

结论：`max_tokens` 不再等价于 Task 失败；不需要新建 Task、重新规划 Project 或启动全新 Builder Attempt。

---

## C. Task Granularity 调整

- `reviewPlanGranularity` 将 `maxExpectedOutputsPerTask` 从“违规”改为警告 `COMPLEXITY_HINT:<task>:<n>><max>`。
- Planner prompt 明确：文件数量只是复杂度提示；只有独立用户价值、独立验收边界、可合法并行、真实架构边界才拆分。
- 保留：Task 独立验收标准、真实 DAG 依赖、共享文件冲突检测、过度拆分审查。
- `PlanProposalRequest` 默认 `maxExpectedOutputsPerTask` 调整为 5；Phase 4C-3B fixture 为 4。

### 证据

- `tests/unit/planning-granularity.test.ts`：4 个输出文件、上限 2 时仍通过，只产生 `COMPLEXITY_HINT`；机械步骤拆分、重复交付、未知依赖、环、过度拆分仍被拒绝。
- C2 真实 Qwen：
  - Task `domain-tags-filtering` 一次交付并修改 `src/model.ts`、`src/store.ts`、`src/commands.ts`（3 个文件）；
  - Task `cli-export-surface` 修改 `src/cli.ts`、`src/export.ts`（2 个文件）；
  - 2 个 Task 都通过原 Task Gate；没有因为 3 个文件被拆成多个 Task；
  - 2 个 Task 各自具有独立用户价值与验收边界，不是机械步骤。

---

## D. Planner Operation 与费用归属

### 数据模型

新增 Migration 011（`planning-metering`）：

- `external_operations`：`attempt_id` 可空，新增 `project_id`；CHECK 强制“Task-scoped 或 Project-scoped 二者且仅其一”。
- `evidence_records`：`planVersionId/taskId/attemptId` 可空；Project 级证据只带 `projectId`，仍写入同一 Evidence 表。
- `budget_ledger_entries`：`taskId/attemptId` 可空；`projectId` 必填，仍使用同一 Reservation / Ledger。
- 不新增第二套 Planner 费用账本，不创建假 Task / Attempt。

### 服务

新增 `PlanningInvocationService`：

- 以 Project 级 `MODEL_INVOCATION` Operation 调用真实 Planner；
- 通过现有 `BudgetService.reserve/settle` 预留与结算；Project + ROLE(`planner`) 账户；
- Provider 返回 Usage 时记录 `MODEL_USAGE_RECORD` 并结算；Usage 不可用时 Operation 和 Reservation 保持 UNKNOWN，不重发、不虚构费用；
- 记录 `PLANNING_MODEL_RESPONSE` Evidence（请求/模型/文本/终止原因）；
- 每次真实请求独立 Operation / Invocation；修订重试也单独计量；
- `evidence_records`、`budget_ledger_entries`、Operation 事件均支持 Project 归属。

`tests/fixtures/phase4c3b-setup.ts` 的默认真实 Planner 调用已切换到该路径；`PlanProposalService` 仍只产出未受信 Proposal，批准与 PlanVersion 激活仍由受信人工命令完成。

### 证据

C2 真实 Qwen 规划：

- 1 次真实 Planner 请求，0 次修订，0 警告；
- Usage：Input 6,703 / Output 17,181 / Cached 0；
- `external_operations`：1 条 Project 级 Operation，`projectId` 有值、`attemptId` 为 null、状态 `SUCCEEDED`；
- Reservation：`SETTLED`；
- Ledger：`RESERVE` + `SETTLE` 各 1 条，`roleId='planner'`，`taskId/attemptId` 均为 null；
- 规划费用未重复计入 Builder；
- 单测 `tests/unit/planning-invocation.test.ts` 另外验证：
  - 0 个 Task / 0 个 Attempt 时仍可记账；
  - Usage 缺失时 Operation/Reservation 为 UNKNOWN，Ledger 只有 RESERVE + UNKNOWN，不产生 SETTLE，不编造成本。

---

## E. Real Qwen Multi-File Delivery

一次 Project Start，`APPROVED_PLAN_REUSE`，真实 DSH `SESSION_PROCESS`，真实 ModelScope Qwen，Egress Gateway `MONITOR_ONLY`。

| 项目 | 结果 |
|---|---|
| 需求数 | 12 |
| Task 数 | 2 |
| Accepted Task | 2/2 |
| 首次通过 | 2/2（0 Repair，1 Attempt/Task，generation 1） |
| 交付记录 | `FIRST_PASS_ACCEPTED` |
| Artifact | 5 个有效文件产物 |
| 实际修改文件 | 5（3 + 2），worktree 外修改 0 |
| 定向测试 | 5 份 TEST_REPORT，全部 passed |
| Builder Session | 2（1.0/Task），全部 CLOSED |
| Egress 请求 | 22，拒绝 0，UNKNOWN 0 |
| 已知 Token | Input 432,450 / Output 25,188 / Cached 333,056 |
| Operation | 27（25 MODEL_INVOCATION + 2 AGENT_DISPATCH），UNKNOWN 0 |
| Integration | `ACCEPTED` |
| Project | `READY_FOR_HUMAN_ACCEPTANCE` |
| Host 阶段耗时 | 约 9.8 分钟 |
| 含规划总耗时 | 约 16.3 分钟 |

`max_tokens` 在本轮真实 Qwen 中未发生（`continuation.rounds = 0`，最后终止原因 `end_turn`）；续跑能力由 C1 的确定性真实 DSH canary 证明。

---

## F. Cross-Window Recovery

复用 Phase 3B-4 的 Cost Scheduling / Timer：

- `phase3b4-cross-process.test.ts`：一个 Node Host 进程完成合法 Task，下一 Task 因价格窗口 DEFER 并持久化等待状态；第二个独立进程恢复同一 Project，Timer 在下一窗口自动启动合法后续 Task，最终达到正式验收；没有第二个 Task Prompt。
- `phase3b4-cross-window.test.ts`：五 Task 项目跨两个折扣窗口完成，Night Dev 报告使用既有 Ledger。
- `phase3b4-pricing.test.ts`：相同 Task / Token 在 IMMEDIATE 与 DISCOUNT_PREFERRED 下产生不同模拟成本；UNKNOWN 付费操作使成本报告保持 PARTIAL/UNKNOWN；过期价格策略、旧 PlanVersion Timer、运行中跨窗口等边界均通过。

本阶段共 13/13 通过。所有价格窗口收益均为 Fake Clock + 受控 Provider 的模拟结果，不声明为真实 DeepSeek 夜间折扣收益。

---

## G. Quality & Efficiency Metrics

### Delivery

见 E 节；C2 之外，C1 受控真实 DSH 也完成 1 个 Task、1 次 Gate ACCEPTED。

### Execution

| 指标 | C2（真实 Qwen） | C1（真实 DSH 受控 Provider） |
|---|---|---|
| Builder Session / Task | 1.0 | 1.0 |
| Session 重建 | 0 | 0 |
| max_tokens 结束 | 0 | 1 |
| Continuation 次数 | 0 | 1 |
| 合法 Continuation 成功 | — | 1 |
| 重复工具调用 | 0 观察到 | 0（read/edit 各一次） |
| 无进展次数 | 0 | 0 |
| Repair 次数 | 0 | 0 |

### Planning

- 真实 Planner 请求：1；Token 6,703 / 17,181 / 0；0 修订；1 次批准；0 重复规划。
- 2 个 Task 都具有独立交付价值；无机械 Task。
- C2 使用 `APPROVED_PLAN_REUSE`，PM/Planner 重新调用为 0。

### Cost

- Planner：Project 级 Operation / Reservation / Ledger，role `planner`，0 重复计入 Builder。
- Builder / Reviewer：继续通过既有 Operation / Reservation / Ledger 归属。
- Provider Request：22（Builder Egress）+ 1（Planner）= 23。
- Token：Planner 6,703 / 17,181 / 0；Builder/Egress 432,450 / 25,188 / 333,056。
- Cost per Accepted Deliverable：在 `FREE_TIER_NO_METERED_PRICE` / 零边际价格下为 0 货币单位；这是免费额度下的账面值，不是 Provider 实际账单。
- UNKNOWN：C2 为 0；UNKNOWN 路径由既有测试与 Planning 单测验证保持 Fail-Closed。

### Efficiency 诊断

- 未重复建立 Session；
- 未反复向模型输入相同完整项目上下文；C1 Continuation 只发送目标、已完成/缺失产物与检查指令；
- 未因文件数量限制产生不合理拆分；
- 未对单个失败反复运行全量测试（C2 为 0 次 Repair，5 次定向测试）；
- 未重复 PM/Planner 调用；
- 未发现没有新增进展的模型往返。

Token 更少不被视为质量更高的证明；本阶段只记录事实。

---

## H. L1 / L2 / L3

### L1（定向）

- `npm run build`：通过。
- `npm run typecheck`：通过。
- C1 真实 DSH canary：通过（1 Session、1 Continuation、Gate ACCEPTED）。
- C1 fake ACP 快速回归：通过。
- 规划粒度、并行 Session、Plan Proposal 桥接、进度、Gateway、Metering、Schema、Planning 记账、v10→v11 升级：通过。
- 真实 DSH 本地 smoke（Phase 4C-2.1）：通过。
- Session 复用收口后，`role-invocation` 15/15、`phase3b2b` 并行、C1 真实 DSH 与 fake ACP 均重新执行通过；Host 路径（`enableSessionReuse`）行为与 C2 运行时一致，未启用复用的历史调用方恢复其原有 invocation-key 语义。

### L2

- 跨窗口 / 跨进程 / 定价 13/13：通过。
- 执行 Budget / Recovery / Evidence / Role Invocation / Context Sources / Egress：通过。

### L3（最终全量）

- `npm run build`：通过。
- `npm run typecheck`：通过。
- `npm test`：**1142/1142 PASS**（0 fail / 0 cancelled / 0 skipped，约 195 秒）。
- Migration/Hash：见 I 节；`assertAcceptanceSchema` 要求 011，历史 checksum 漂移仍被拒绝。
- 原 Phase 4C-3B 的 1137 项全部保留；`npm test` 新增 5 项：C1 快速续跑回归、Planning 记账 2 项、v10→v11 升级 1 项、多文件复杂度提示 1 项。真实 DSH C1 live 在 `tests/live` 单独执行通过，不计入 `npm test` 的 1142。

---

## I. Migration / Hash

- Migration 011 `planning-metering` 已加入 `acceptanceMigrations`；`schema_migrations` 记录并校验其 SHA-256 checksum。
- `assertAcceptanceSchema` 现在要求 011；修改历史 checksum 仍触发 `MIGRATION_DRIFT` / `ACCEPTANCE_SCHEMA_REQUIRED`。
- `tests/integration/phase4c3c-planning-migration.test.ts`：
  - 从 v10 真实升级到 v11；
  - 预置 TaskAttempt / Operation / Evidence / Reservation / Ledger 行；
  - 升级后所有 ID 行保持不变；
  - `PRAGMA foreign_key_check` 为空、`PRAGMA integrity_check` 为 `ok`；
  - 新 CHECK 拒绝“同时有 attempt 与 project”和“两者都没有”的 Operation。
- `migrate()` 现在在迁移事务内临时关闭 FK 强制执行，并在 COMMIT 前执行 `PRAGMA foreign_key_check`，随后恢复 `foreign_keys=ON`；这是 SQLite 表重建的标准 12 步流程所需的受控变更，不改变运行期 FK 语义。
- Migration 001–010 未修改。

---

## J. 尚未完成的生产能力

1. **OS 隔离未验证**：真实 DSH 仍以 `NO_OS_ISOLATION_VERIFIED` 运行，生产级沙箱/容器隔离未补齐。
2. **真实账单核对未实现**：Planner/Builder 成本使用免费额度零边际价格，未与 Provider 账单对账，不声明真实节省比例。
3. **真实 Qwen max_tokens 未自然触发**：C2 中真实 Qwen 正常结束；续跑能力由真实 DSH + 本地受控 Provider 的 C1 证明，不是真实公网模型的 max_tokens 现场。
4. **Planner 调用路径**：当前是受信 Host 直接 Provider 调用 + 统一 Operation/Budget/Evidence/Ledger，尚未像 Builder 一样经过 Egress Gateway / per-Attempt Permit；生产化前需纳入同一出口与凭证治理。
5. **跨窗口收益是模拟**：Fake Clock + 受控 Provider，不代表真实 DeepSeek 夜间折扣。
6. **长时间 Night Dev**：尚未进行多 Milestone、跨真实时间窗口、人工暂停/恢复的整夜无人值守验证。
7. **人工身份认证 / Web 运维界面**：未实现，仍依赖受控 CLI 与人工批准。

---

## K. Next Phase

按计划进入 **Phase 4D — Real Night Dev & Long-Running Autonomous Delivery Validation**：

- 真实模型 + 真实时间窗口 + 跨进程持续推进；
- 正式记录费用并保留 UNKNOWN；
- 支持人工暂停、查看、恢复；
- 多 Milestone 逐步验收；
- 识别真实异常与无进展；
- 在规定安全边界内长时间自主运行（仍不授权未经批准的付费 DeepSeek Canary）。

---

## 核心问题

**AgentFlow 是否已经不再依赖较小的 Task 颗粒度和不断增加的单次输出 Token 上限，而能在合法的执行边界持续接续一个真实的软件开发任务？**

是（在受控真实模型范围内）：

- 一个 Task 对应一个 Builder Session，`max_tokens` 后在同一可信 Session 内继续，而不是新建 Task / Session / Plan；
- 一个 Task 可以跨多轮修改 3–5 个文件，并由原 Task Gate 验收；
- Planner 真实调用进入 Project 级统一 Operation / Usage / Ledger，不再绕过费用记录；
- 继续保留 UNKNOWN Fail-Closed、Workspace Fence、人工批准与 MONITOR_ONLY。

尚未证明的部分（真实公网模型的 max_tokens 现场、生产 OS 隔离、真实账单对账、整夜长时间运行）已在 J 节明确列出，不并入本阶段 PASS 声明。

---

## 变更清单

核心：

- `src/application/autonomy/continuation.ts`
- `src/application/autonomy/planning.ts`
- `src/application/autonomy/plan-proposal.ts`
- `src/application/autonomy/planning-invocation.ts`（新增）
- `src/application/roles/invocation.ts`
- `src/application/roles/result-sets.ts`
- `src/application/roles/execution-evidence.ts`
- `src/application/agents/orchestrator.ts`
- `src/application/execution/kernel.ts`
- `src/application/execution/evidence.ts`
- `src/application/execution/budget.ts`
- `src/application/execution/operations.ts`
- `src/application/execution/role-attribution.ts`
- `src/application/model-reconciliation.ts`
- `src/application/context/sources.ts`
- `src/application/autonomy/cost-report.ts`
- `src/application/agents/live-guard.ts`
- `src/main.ts`
- `src/domain/execution/models.ts`
- `src/infrastructure/persistence/sqlite/database.ts`
- `src/infrastructure/persistence/sqlite/migrations/011-planning-metering.ts`（新增）

测试：

- `tests/live/phase4c3c-max-tokens-continuation.test.ts`（新增）
- `tests/integration/phase4c3c-planning-migration.test.ts`（新增）
- `tests/unit/planning-invocation.test.ts`（新增）
- `tests/integration/phase4c3c-continuation.test.ts`
- `tests/fixtures/phase4c21-model-servers.ts`
- `tests/fixtures/phase4c21-host-process.ts`
- `tests/fixtures/phase4c3b-setup.ts`
- `tests/unit/planning-granularity.test.ts`
- `tests/integration/phase3b2b-parallel.test.ts`
- `tests/integration/phase3b1-final-schema.test.ts`
- `tests/integration/model-gateway.test.ts`
- `tests/integration/model-metering.test.ts`
- `tests/live/phase4c3b-planning-delivery.test.ts`
