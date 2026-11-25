# Phase 4D Final Report — Controlled Real-Time Night Dev

PHASE：4D
STATUS：**PARTIAL — Controlled Real-Time Night Dev（真实时钟与隔离已验证；M1 真实交付；M2 被真实模型大文件编辑限制阻塞；Project 未达到技术验收）**

配套文档：

- `docs/PHASE_4D_RUNTIME.md`
- `docs/PHASE_4D_NIGHT_RUN.md`

基线：Phase 4C-3C PASS（1142/1142）
本阶段全量：**1144/1144 PASS**（原 1142 项保留，新增 Night 控制/CLI 测试与 Migration 外键顺序测试）

---

## A. Runtime 与实际 OS / 容器环境

- Windows 11；Node v24.22.1；DSH `@deepseek-ai/dsh@0.2.2-rc.1`；ModelScope 免费 Qwen `Qwen/Qwen3.8-27B`。
- Host 在 **独立 Windows 本地账户** `CodexSandboxOffline` 下运行：`CreateProcessWithLogonW(LOGON_WITH_PROFILE)`、自定义环境、Windows Job Object（`KILL_ON_JOB_CLOSE` + 内存上限）。
- 边界实测：sandbox 读写/runtime/DSH/系统只读 ALLOW；`C:\Users\rau12`、`.ssh`、sandbox secrets、其他仓库 DENY（EPERM）。
- 运行期间对沙箱账户在 `D:\project` 上施加 NTFS deny ACE；运行停止后已移除并恢复原 ACL。
- **未使用容器/VM，也没有 OS 级网络隔离**。Provider 目标限制由 Egress Gateway 与 DSH overlay 实现；完整生产隔离仍需容器/VM + 网络 ACL。
- `MODELSCOPE_API_KEY` 只存在于 Host 环境；DSH 只获得一次性 `AGENTFLOW_EGRESS_KEY`。

## B. SQLite Migration 011 专项核查

- `migrate()` 在 `BEGIN IMMEDIATE` **之前**关闭 `foreign_keys`，单事务完成 011 表重建，COMMIT 前执行 `PRAGMA foreign_key_check`，`finally` 恢复 `foreign_keys=ON`；异常/回滚同样恢复。
- 已发布 Migration 001–011 的 SQL/checksum 未修改；`assertAcceptanceSchema` 要求 011。
- 专项测试：
  - 含 TaskAttempt/Operation/Evidence/Reservation/Ledger 行的 v10 → v11 升级：行 ID 保持、FK check 空、integrity ok；
  - 失败迁移在 FK-off 期间插入非法引用，COMMIT 前被 `foreign_key_check` 拒绝并整体回滚，连接恢复 `foreign_keys=1`；
  - `phase3b1-final-schema` 验证 011 必须存在且 checksum 匹配。

## C. Host 启动、重启和恢复

- 单实例：`night-host.lock` 原子 `wx` + PID 存活检查；第二实例被 `NIGHT_HOST_ALREADY_RUNNING` 拒绝；stale lock 可回收。
- 启动顺序：持久 Project/Plan → Egress/Operation 恢复 → 关闭上一进程遗留 OPEN Session（`HOST_RESTART_ORPHAN_CLOSED`，不重放 Prompt）→ Writer Fence 回收 → 窗口/控制检查 → Driver。
- 本次真实观察：3 次 `HOST_STARTED`、7 次 `HOST_RECOVERED`；第二实例被拒绝 1 次；stale lock 均在重启后回收。
- 未出现两个 Host 同时对同一 Project 派发；未重复创建已成功 Task。

## D. 真实夜间运行窗口

- 配置窗口：`Asia/Shanghai` 22:00–07:00，由配置读取，不写死。
- 使用真实系统时钟；Host 在 21:54 左右进入 `WAITING_FOR_WINDOW`，真实等待至 22:00 后派发 Task 1；没有 Fake Clock、没有手动推进 Timer、没有直接调用内部回调绕过 Timer。
- 运行在 23:45 受信 STOP；覆盖真实夜间时段，不是因为窗口过短而提前结束。

## E. 实际项目及需求范围

- 项目：`QuantWorkbench/packages/quant_core` 的隔离副本（真实 Python 包，numpy/pandas，真实测试）；全新 Git 仓库；不修改原项目主分支。
- R1/R2：`profit_factor`、`ulcer_index` 与既有指标不回归。
- R3/R4：`metrics_snapshot()` JSON-safe、`metrics_summary()` canonical 优先级。
- 可写范围：3 个 `src/quant_core/*.py`；测试固定为两个 pinned Node→Python 验收桥。
- Milestone：M1 `Canonical risk metrics`、M2 `Reporting metrics snapshot`、INTEGRATION。

## F. 真实 Plan Proposal 与受信 Approval

- 真实 Qwen：Input 5,517 / Output 10,848 / Cached 0；0 修订；0 警告；2 Task；按独立验收边界拆分，无文件数量机械拆分。
- Project 级 Planning Operation 进入统一 Operation/Reservation/Ledger：role `planner`，task/attempt 为 null，Reservation SETTLED。
- `human:phase4d-owner` 一次受信批准；PlanVersion 激活；无自动批准权限。

## G. Task / Milestone / Project 验收

| 项目 | 结果 |
|---|---|
| M1 Task `canonical-risk-metrics` | COMPLETED / ACCEPTED；真实 Qwen 修改 `metrics.py`；pinned Python 桥测试通过；Integration 合入（`76ec219`） |
| M2 Task `reporting-json-snapshot` | **未完成**；8 个 Attempt；Worktree 始终 clean；无 Artifact；Gate 未接受 |
| M1 Milestone | 任务已验收并入集成，但正式 Milestone 状态仍 PENDING（Project 未到正式验收阶段） |
| M2 Milestone | 未完成 |
| Integration | `MERGED`（仅 M1） |
| Project | **未到** `READY_FOR_HUMAN_ACCEPTANCE` |
| 原 Task Gate | M1 ACCEPTED；M2 未进入可接受状态 |

## H. 人工暂停、查看与恢复

- 只读 CLI：`status/tasks/sessions/costs/actions/report`；不触发模型请求。
- 真实 pause/resume：
  - 等待窗口期间 4 次 pause/resume；
  - 真实 Task 1 执行期间 pause，确认不再调度新 Task，当前 Prompt 按安全策略等待结算后 resume；未丢失 Artifact。
- `stop`：STOP_REQUESTED → 等待可确认 Session → STOPPED；生成 `night-report.json`/`.md`。
- 人工例外操作：`resolve`（AUTHORIZE_REPAIR）、`retry`、`reconcile-agent`、`release-fence`、`acknowledge-unknown-cost`。
- Human Action：11 条（2 DIAGNOSE_OR_REPLAN、2 AUTHORIZE_ATTEMPT_OR_REPLAN、6 RECONCILE_UNKNOWN_OPERATION、1 ACKNOWLEDGE_UNKNOWN_COST）；4 已解决，7 仍 OPEN。

## I. Session、Operation、UNKNOWN 与 Workspace Fence

- Attempt：M1 1 个；M2 8 个（7 FAILED/CANCELLED，第 8 个 DISPATCHING）。
- Builder Session：8（7 CLOSED，1 OPEN——停止时仍在执行的 Prompt）；没有同一 Attempt 的重复 Session。
- Continuation：4 条 `CONTINUATION_DIRECTIVE`，全部 `max_tokens`，同一 Session 内合法续跑。
- Operation：33 MODEL_INVOCATION SUCCEEDED、1 UNKNOWN、1 DISPATCHING；7 AGENT_DISPATCH SUCCEEDED、1 FAILED、2 PREPARED、1 UNKNOWN。
- UNKNOWN：2 个 Operation、1 个 UNKNOWN Reservation、1 个 HELD Reservation；Provider 33 requests / 31 results。
- UNKNOWN 未盲重发；最终 AGENT_DISPATCH 与 MODEL_INVOCATION 保持 UNKNOWN；Writer Fence 对 Attempt 8 保持 HELD；M1 Fence RELEASED。
- M2 Worktree clean，无未授权写入；M1 交付保留。

## J. Provider Usage、Ledger 与真实费用

- Planner：5,517 / 10,848 / 0。
- Builder Egress：33 请求；Input 707,253 / Output 58,009 / Cached 237,312。
- Ledger：69 条（35 RESERVE / 33 SETTLE / 1 UNKNOWN）。
- Reservation：33 SETTLED / 1 UNKNOWN / 1 HELD。
- 价格来源：`FREE_TIER_NO_METERED_PRICE`（零边际价格）；未与 Provider 账单对账。
- 账面实际费用 0；`Cost per Accepted Deliverable` 0（仅 M1）；UNKNOWN 成本保留且未编造 SETTLE。
- **未声明真实折扣收益**；无 DeepSeek 付费调用。

## K. 无效调用、返工与人工介入分析

- M2 8 个 Attempt，0 个 Artifact；4 次真实 max_tokens Continuation；2 次 DSH Prompt 超时 UNKNOWN；0 次 UNKNOWN 重发。
- 真实失败链：
  1. 33KB `reporting.py` 在 32k 上下文下重复读取，`usage 36,830/32,768` 超容量；
  2. `max_tokens` + 无源码变化触发 Continuation Stall；
  3. 重规划 PM 复用旧 Context Package deadline，`INVOCATION_DEADLINE`；
  4. 旧 Session 占用并发、UNKNOWN 触发 Writer Fence quarantine、Attempt 上限；
  5. 人工对账/释放后，64k 上下文仍无法在 900s Prompt 内完成编辑。
- 人工介入集中在异常处理，不是逐 Task Prompt；M1 从一次 Project Start 自动完成。但 M2 的最终失败需要人工对账/重试，未达到“完全自主多 Milestone 交付”。

## L. L1 / L2 / L3 与 Migration 保护

- `npm run build`：通过。
- `npm run typecheck`：通过。
- L1：Night CLI/控制、Migration 011 外键顺序、v10→v11 升级、规划粒度、Session 复用、Continuation、真实 DSH C1、本地 smoke 均通过。
- L2：跨进程/跨价格窗口 13/13、预算/恢复/Evidence/Role Invocation/Egress 通过。
- L3：`npm test` **1144/1144 PASS**（0 fail / 0 cancelled / 0 skipped，约 192 秒）。
- 原 1142 项全部保留；新增 2 项（Night 控制/CLI、Migration FK 顺序）；Migration/Hash 保护继续有效。

## M. 尚未达到的生产条件

- 真实容器/VM 与 OS 网络隔离未验证；当前只是独立用户 + NTFS/Job Object。
- Provider 账单对账未实现；免费额度零边际价格不是实际账单。
- 人工身份认证未实现（受信 CLI 使用 actor 字符串）。
- 真实 DeepSeek 夜间折扣/付费 Canary 未授权、未验证。
- 大文件代码编辑能力不足：真实 Qwen 在 33KB 单文件上 8 次尝试未产生修改。
- M2 未交付、Project 未 READY；7 条 Human Action 仍 OPEN；1 个 Session OPEN、1 个 Writer Fence HELD、2 个 Operation UNKNOWN 仍需下一次恢复/对账。
- 长时间多 Milestone 可靠性、真实计费、生产级隔离、跨真实夜间多日运行仍未验证。

## N. 下一阶段建议

1. 修复重规划路径：PM/Planner 必须生成新的 Context Package/Invocation deadline，禁止复用过期 invocation；保留 `replanFromGeneration` 诊断，但不得以复用旧上下文完成重规划。
2. 大文件编辑能力：为 DSH Builder 提供 bounded patch/apply_patch 或 diff 工具；继续以“独立验收边界”拆 Task，不以文件数量机械拆分；对已存在基线文件明确“未修改 ≠ 完成”。
3. Quarantine 自动恢复：为 `recoverWriterFences` 增加受控 quarantine 复核/释放流程；保留 UNKNOWN 成本，不重发原请求。
4. 生产隔离：容器/VM、无 Home/SSH 挂载、网络 egress ACL、只读系统、凭据注入与资源限额；在取得证据前不得把当前独立用户沙箱升级为生产信任。
5. 真实账单核对与人工身份认证；真实 Provider 分时价格必须有独立授权与 Price Window Policy。
6. 在 4E 中完成 M2 等价交付并达到正式 Project 验收；在此之前不得声明 Phase 4D PASS。

---

## PASS 标准核对

| # | 标准 | 结果 |
|---|---|---|
| 1 | 受控隔离运行环境 | 满足（独立用户 + 边界探针；非容器/VM/网络隔离） |
| 2 | 真实系统时间 | 满足 |
| 3 | 批准的真实窗口启动 | 满足（22:00 真实窗口） |
| 4 | 受信 Plan Approval | 满足 |
| 5 | 一次 Start 后无需逐 Task Prompt | 部分满足（M1 自主；M2 人工例外恢复） |
| 6 | 真实 DSH/Qwen 执行实际工程 | 满足（M1；M2 尝试 8 次） |
| 7 | Task 在合法边界持续接续 | 满足 Continuation 机制；M2 未产出 |
| 8 | 至少两个 Milestone 正式验收 | **未满足**（仅 M1 Task 验收，M2 未完成） |
| 9 | Git Integration 正确 | M1 满足；M2 无交付 |
| 10 | 实际测试通过 | M1 满足；M2 无 Artifact |
| 11 | Project 合法技术验收 | **未满足** |
| 12 | 人工暂停/恢复真实验证 | 满足 |
| 13 | Host 重启恢复 | 满足（等待/阻塞/异常恢复；无重复派发） |
| 14 | UNKNOWN 不盲重发 | 满足 |
| 15 | 无未授权写入 | 满足（Worktree clean；Fence 未越权） |
| 16 | Usage/Ledger 可追踪 | 满足（含 UNKNOWN 保留） |
| 17 | 不被任意默认预算/Turn 阻断 | 基本满足；Attempt/Repair 为配置安全界，人工授权后调整 |
| 18 | 默认全量测试 | 满足（1144/1144） |
| 19 | 不伪造折扣/生产结论 | 满足 |

因 #8 / #11 未满足，STATUS 为 **PARTIAL**，不是 PASS。

---

## 三个问题

**1. AgentFlow 能否在真正的夜间时段连续推进项目，而不是依靠 Fake Clock 模拟？**

能。Host 使用真实系统时钟，在 22:00–07:00 配置窗口真实等待并启动 Task；没有 Fake Clock、没有手动推进 Timer。M1 在真实窗内由真实 Qwen/DSH 完成并通过 Gate；M2 也在真实时间中持续尝试，直到受信停止。

**2. 用户完成一次目标和权限批准后，系统能否自主推进多个 Milestone，直至正式技术验收或确实需要人工处理的障碍？**

部分能。一次 Project Start 后 M1 自主完成并合入；M2 在真实模型大文件编辑限制下持续多轮尝试并触发无进展/UNKNOWN，最终需要人工对账、重试与停止，未达到第二个 Milestone 或 Project 正式技术验收。因此本阶段是 PARTIAL，不是完整多 Milestone PASS。

**3. 当 Host 退出、任务暂停、模型中断或出现无进展时，系统能否不重复外部副作用、不丢失交付成果地安全继续？**

在已验证路径上能：单实例锁与 stale lock 回收、启动时孤儿 Session 收敛、UNKNOWN 不重发、Writer Fence 在未知操作下保持隔离、人工对账后才释放、Worktree/Evidence/M1 交付保留；暂停不启动新 Task，停止保留 UNKNOWN。但 M2 的最终 UNKNOWN/Fence HELD 仍需下一次恢复或人工处理，不能声称已完成全自动安全续跑。
