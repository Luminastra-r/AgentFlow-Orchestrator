# Phase 4D Night Run — Controlled Real-Time Night Dev

本文件记录 2026-11-11 真实夜间窗口内的受控 Night Dev 试运行事实。运行在 `D:\agentflow-night-sandbox`，使用真实系统时钟、独立 Windows 沙箱账户、真实 DSH、真实 ModelScope Qwen 与正式 Task/Integration Gate。

## 1. 试运行项目

- 来源：`D:\project\QuantWorkbench\packages\quant_core`（现有真实 Python 包，numpy/pandas；0.3MB 源码）。
- 隔离副本：复制到 `D:\agentflow-night-sandbox\project\quant-core-source`，再由 setup 生成全新 Git 仓库 `data\repo-quant-core`（不复用原仓库历史，不修改原项目）。
- 运行环境：Workbuddy vendor Python 3.13.14 + 复制到沙箱的 venv `site-packages`；Python 测试通过 Node 验收桥执行。
- 目标：为 `quant_core` 增加两个指标并暴露 JSON 安全的 reporting snapshot，不回归既有指标。
- 需求（R1–R4）：
  - R1：`compute_equity_metrics` 增加 `profit_factor`（正收益/负收益绝对值；无亏损为 None，无盈利为 0.0）与 `ulcer_index`（均方回撤平方根，decimal）。
  - R2：保持现有 `sharpe/sortino/max_dd/calmar/cagr` 对批准 fixture 的值不变。
  - R3：新增 JSON-safe `BacktestResult.metrics_snapshot()`，覆盖新指标及核心指标，非有限值转为 None。
  - R4：`metrics_summary()` 暴露新指标，且 `extra_metrics` 不能覆盖 canonical 值。
- 批准检查（pinned）：
  - `tests/night_metrics.test.ts` → `pinned-test-v1-<sha256>`（R1/R2）
  - `tests/night_reporting.test.ts` → `pinned-test-v1-<sha256>`（R3/R4）
- 可写范围：`src/quant_core/metrics.py`、`src/quant_core/reporting.py`、`src/quant_core/__init__.py`。
- Milestone：M1 `Canonical risk metrics`、M2 `Reporting metrics snapshot`、INTEGRATION。

## 2. 真实规划与批准

| 项目 | 结果 |
|---|---|
| Planner | 真实 Qwen / ModelScope |
| Token | Input 5,517 / Output 10,848 / Cached 0 |
| 修订 | 0 |
| 警告 | 0 |
| Task | 2（`canonical-risk-metrics` → `reporting-json-snapshot`） |
| 文件机械拆分 | 无；2 Task 按独立验收边界 |
| 批准 | `human:phase4d-owner`，一次受信批准 |
| Planner 费用归属 | 1 条 Project 级 Operation，Reservation SETTLED，Ledger RESERVE+SETTLE，role `planner`，taskId/attemptId 为 null |

## 3. 真实时间线（Asia/Shanghai）

| 时间 | 事件 |
|---|---|
| 21:43–21:54 | setup、隔离边界探针、Host 启动并在真实时钟下等待窗口；pause/resume；一次崩溃/重启；第二实例被单实例锁拒绝 |
| 22:00 左右 | 真实窗口开启，Host 从 WAITING_FOR_WINDOW 转 RUNNING，派发 Task 1 |
| 22:01 | 在真实 Task 1 执行中执行 pause，确认不再调度新 Task，随后 resume |
| 22:04 左右 | Task 1 `canonical-risk-metrics` Gate ACCEPTED，Integration 合入（head `76ec219`） |
| 22:04–23:43 | Task 2 `reporting-json-snapshot` 8 个 Attempt（真实 Qwen/DSH），含 4 次真实 max_tokens Continuation、2 次 UNKNOWN DSH Prompt、人工对账与重试 |
| 23:45:18 | 受信 STOP_REQUESTED |
| 23:45:21 | Host STOPPED，生成 `night-report.json` / `.md` 与最终状态 |

整个运行期间使用真实系统时钟；没有 Fake Clock、没有手动推进 Timer。

## 4. Milestone 1：真实交付（ACCEPTED）

- Qwen 真实修改 `src/quant_core/metrics.py`：
  - 新增 `profit_factor`：`gross_profit / abs(gross_loss)`；无亏损返回 `None`，无盈利返回 `0.0`；
  - 新增 `ulcer_index`：`sqrt(mean(drawdown**2))`；
  - 保持既有指标不变。
- Worktree：仅 `metrics.py` 变更；提交由集成流程合入。
- 验收：pinned Python bridge 测试通过；原 Task Gate ACCEPTED；Integration MERGED。
- 这是真实模型在真实 DSH/真实 Git/真实测试下的可验证交付。

## 5. Milestone 2：未完成（真实模型限制）

`reporting-json-snapshot` 的验收文件 `reporting.py` 约 33KB。真实 Qwen 8 个 Attempt 均未写出变更，Worktree 始终 clean。观察到的真实原因链：

1. **Attempt 1/2**：真实 `max_tokens` 各 2 轮（共 4 条 `CONTINUATION_DIRECTIVE`，`a6019891:r1/r2`、`77b79d04:r1/r2`）；同一 Session 合法续跑，但模型持续读取大文件，未产生编辑；mutation 签名无进展，触发 `AUTONOMY_CONTINUATION_STALLED`。
2. **Attempt 3**：`replanFromGeneration=3` 触发 PM 复检，复用旧 Context Package/Invocation deadline，报 `INVOCATION_DEADLINE`。
3. **Attempt 4**：32k 上下文实际使用 36,830/32,768（`usage_update` 超容量），DSH Prompt 900s 超时 → `AGENT_DISPATCH` UNKNOWN；Writer Fence 保持隔离。
4. **Attempt 5**：上一进程遗留的 OPEN Session 占满 Profile 并发（`AGENT_CONCURRENCY_LIMIT`）。
5. **Attempt 6**：Attempt 上限；随后 `WORKSPACE_BUSY`（UNKNOWN 导致的 Quarantine）。
6. **Attempt 7**：人工对账 UNKNOWN、关闭 Session、释放 Quarantined Fence 后才允许新 Attempt。
7. **Attempt 8**：overlay contextWindow 提高到 65,536（实际 36,849/65,536），并提供 bounded anchor/excerpt 与失败检查详情；模型仍无文件写入，900s Prompt 超时，产生新的 UNKNOWN `AGENT_DISPATCH`。

最终 `reporting.py` 未修改，M2 验收测试保持红色；Project 未进入 READY。没有为了通过而降低验收标准、替换测试或伪造交付。

## 6. 人工操作与恢复

- `host-control` 累计 20 条：4 次 PAUSE_REQUESTED、4 次 RESUMED、3 次 HOST_STARTED、7 次 HOST_RECOVERED、1 次 STOP_REQUESTED、1 次 STOPPED。
- Human Action：11 条（4 已解决，7 仍 OPEN）：
  - 2 × `DIAGNOSE_OR_REPLAN`
  - 2 × `AUTHORIZE_ATTEMPT_OR_REPLAN`
  - 6 × `RECONCILE_UNKNOWN_OPERATION`
  - 1 × `ACKNOWLEDGE_UNKNOWN_COST`
- 实际使用的受信 CLI 操作：pause/resume（等待期与真实 Task 执行期）、resolve、retry、reconcile-agent、release-fence、stop。
- 未自动批准新权限；未重发 UNKNOWN Prompt；未删除 Worktree/Evidence；M1 交付保留。

## 7. Session / Operation / UNKNOWN / Fence

| 指标 | 值 |
|---|---|
| Attempt | M1 1 个 SUCCEEDED；M2 8 个（7 FAILED/CANCELLED，第 8 个 DISPATCHING） |
| Builder Session | 8（7 CLOSED，1 OPEN：停止时仍在执行的 Prompt） |
| Session 重建 | 每次 Attempt 一个新 Session；没有同一 Attempt 内重复 Session |
| Continuation | 4 条 DIRECTIVE，全部 `max_tokens`，同一 Session 内合法续跑 |
| Operation | 33 MODEL_INVOCATION SUCCEEDED、1 UNKNOWN、1 DISPATCHING；7 AGENT_DISPATCH SUCCEEDED、1 FAILED、2 PREPARED、1 UNKNOWN |
| Reservation | 33 SETTLED、1 UNKNOWN、1 HELD |
| UNKNOWN | 2 个 Operation（AGENT_DISPATCH + MODEL_INVOCATION）；1 个 UNKNOWN Reservation；1 个 HELD Reservation |
| Provider 请求 | 33 requests / 31 results（2 个请求无结果，按 UNKNOWN 处理，未重发） |
| Writer Fence | M1 RELEASED；M2 最终 HELD（Attempt 8 的 UNKNOWN Agent Dispatch；未越权写入） |
| Worktree | M2 clean，无未授权写入；M1 已合入 Integration |

## 8. Provider Usage 与费用

| 项目 | 值 |
|---|---|
| Planner | 5,517 / 10,848 / 0 |
| Builder Egress | 33 请求，Input 707,253 / Output 58,009 / Cached 237,312 |
| MODEL_INVOCATION | 33 SUCCEEDED + 1 UNKNOWN + 1 DISPATCHING |
| Ledger | 69 条：35 RESERVE / 33 SETTLE / 1 UNKNOWN |
| 价格来源 | `FREE_TIER_NO_METERED_PRICE`，零边际价格 |
| 实际费用 | 0 账面货币单位（实际账单未核对） |
| Cost per Accepted Deliverable | 0（仅 M1；按免费额度账面计算） |
| UNKNOWN 成本 | 保留；未编造 SETTLE；未重发原请求 |
| 折扣收益 | 未声明；Provider 无真实夜间优惠证据 |

## 9. 最终状态

- `night-report.json`：`state=STOPPED`、`formal=NONE`、`integration=MERGED`；
- Tasks：1 COMPLETED/ACCEPTED，1 DISPATCHING；
- Milestones：M1/M2/INTEGRATION 均为 PENDING；Project 未到 READY_FOR_HUMAN_ACCEPTANCE；
- 结论：M1 真实交付；M2 被真实模型大文件编辑能力与 DSH Prompt 时限阻塞；本阶段不能声明完整多 Milestone PASS。

证据目录：

- `D:\agentflow-night-sandbox\data\night.db`（Operation/Attempt/Session/Ledger/Control/HumanAction）
- `D:\agentflow-night-sandbox\data\evidence`（全部 Evidence blob）
- `D:\agentflow-night-sandbox\data\night-report.json` / `.md`
- `D:\agentflow-night-sandbox\data\night-status.json`
- `D:\agentflow-night-sandbox\data\boundary-proof.json`
- `D:\agentflow-night-sandbox\data\repo-quant-core`、`data\worktrees`、`data\integration`
