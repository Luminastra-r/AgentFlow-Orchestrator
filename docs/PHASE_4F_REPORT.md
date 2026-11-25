# Phase 4F — Operational Reliability Closure & Real Night Dev Revalidation

PHASE：4F

STATUS：**PASS — Phase 4F, Controlled Autonomous Night Delivery & Operational Reliability Closure**

本阶段只处理 Phase 4E 已确认的运行可靠性问题：Egress 超时/取消语义、Formal Verifier Fence 生命周期、证据充分的本地 Patch 自动恢复、已知测试竞态，以及在干净隔离工程上的真实夜间自主交付复验。没有新增 Agent 角色、Task Queue、EventEngine、ModelGateway、Budget Ledger、Planning Engine 或 Patch 引擎。

基线：4E 为 PASS，1152 项测试；本阶段结束时代码测试为 **1164 项**（新增 12 项 4F 定向测试）。

---

## A. Provider Timeout / Abort 实测

### A1. 超时类型与状态

Egress Gateway 的 upstream 请求现在区分并可配置：

| 类型 | 配置 | 状态语义 |
|---|---|---|
| 连接失败（DNS/TCP/TLS/connect timeout） | Node/undici | `FAILED` + `failure_phase=PRE_SEND`；未发送，不重发 |
| 首响应等待 | `firstResponseTimeoutMs`（夜间 300s） | `UNKNOWN` + `abort_reason=FIRST_RESPONSE_TIMEOUT` + `POST_SEND_UNCONFIRMED` |
| Streaming 空闲 | `streamIdleTimeoutMs`（180s） | `UNKNOWN` + `STREAM_IDLE_TIMEOUT`；关闭上游 socket |
| 非流式 Body 空闲 | `streamIdleTimeoutMs` | `UNKNOWN` + `BODY_IDLE_TIMEOUT` |
| 请求总生命周期 | `totalTimeoutMs`（900s） | `UNKNOWN` + `TOTAL_TIMEOUT` |
| 客户端断开 | 下游 `res.close` | 中止上游；若 Provider 已报 Usage 则仍 `SUCCEEDED`，否则 `UNKNOWN` |
| Host 停止 | `cancelLive('HOST_CANCELLED')` | 中止所有 live 请求；Operation 保持 `UNKNOWN`，Reservation 不归零 |
| DSH 进程退出 | Session 生命周期 | 走既有 Session/Operation recovery，不重放 |

Dispatch lease 由 `max(timeoutMs, totalTimeoutMs + 30s)` 推导，避免健康但较慢的请求因 lease 先到期而被误判 UNKNOWN。

### A2. 受控 AbortController

- 每个 upstream 请求拥有独立 controller；Host 停止、客户端断开、各阶段超时均通过受信信号中止。
- 中止只结束本地等待，不宣称 Provider 已停止计算，也不自动退还 Reservation。
- 已确认 Provider Usage 仍按可信证据结算；无法确认时保留 `UNKNOWN`。
- 所有 timer 在成功、失败、取消、客户端断开路径清理；`close()` 调用 `cancelLive` 并强制关闭剩余连接。

### A3. 定向测试结果（`tests/integration/egress-gateway.test.ts`）

19/19 通过，其中 4F 新增：

- `4F-A1`：首响应超时 → 502 `EGRESS_UNKNOWN`；上游只收到 1 次请求；Operation `UNKNOWN`，dispatchCount=1；Reservation `UNKNOWN`；无 SETTLE；evidence `abort_reason=FIRST_RESPONSE_TIMEOUT`；无主 socket 已释放。
- `4F-A2`：SSE 中途停滞 → 已发出的 200 流被截断；Operation/Reservation `UNKNOWN`；`STREAM_IDLE_TIMEOUT`；上游连接关闭。
- `4F-A3`：合法的较长流式响应（周期性 chunk）→ `SUCCEEDED`、Reservation `SETTLED`，空闲阈值没有误杀正常推理。
- `4F-A4`：客户端断开 → 上游 socket 关闭；无 Usage 时保持 `UNKNOWN`；`CLIENT_DISCONNECTED`。
- `4F-A5`：Host `cancelLive` → live 请求中止；Operation/Reservation `UNKNOWN`；没有把本地 Abort 当成功。
- `4F-A6`：连接前失败 → `FAILED`（不是 `UNKNOWN`）；evidence `failure_phase=PRE_SEND`；成本保守保留 UNKNOWN，等待对账。

所有路径均验证：**已发送请求不自动重发**。

---

## B. Formal Verifier Fence 生命周期收口

### B1. `runFormal` 审计与修复

- Integration Verifier 在 `issue()` 时取得 `fake-acceptance/<proofId>` 共享 Workspace Fence。
- 正常成功、检查失败、异常抛出、取消与 Host 重启路径现在统一在 `finally` 中调用受信 `settle`。
- `settle` 的释放前置条件：
  1. proof 已证明 quiescent；
  2. 重新观测 approved snapshot 且 digest 与 proof 一致；
  3. 不存在其它活跃 Fence（不含本 verifier）；
  4. 所有 Agent Session 已 CLOSED；
  5. integration Worktree 无未提交变更（Host 自有 `.fake-acceptance-*` 临时目录除外）。
- 任一条件不满足 → `QUARANTINED`，不执行无条件释放。
- 释放幂等；重复释放返回 `ALREADY_SETTLED`。
- Fence token 绑定 owner + generation；旧 verifier 无法释放新 verifier 的 hold。
- 完成后 `formalEffectiveness` 仍可在 `RELEASED` 状态下对同一不可变 proof 做只读复核；`QUARANTINED` 不再被当作 CURRENT。
- Host 重启时，构造期仍把上一进程残留的 HELD `fake-acceptance/%` 置为 QUARANTINED，而不是自动解锁。

### B2. 定向测试

- `phase3b1-final-mini`：正常 release、重复 release、generation 隔离、独立 blocker → QUARANTINE 且 effectiveness=UNKNOWN；2/2 通过。
- `phase3b2b-integration`：真实自动 Formal 完成后，verifier Fence 行为 `RELEASED`，无需 `release-integration-fence`，`formalEffectiveness=CURRENT`。
- `phase3b2a-dag-e2e`、`phase3b1-final-mini` 原有正式验收路径保持通过。

---

## C. UNKNOWN 与自动恢复边界

### C1. 区分判断

自动恢复只处理“**本地文件写入结果已知、Prompt 结果未知**”的场景：

- Provider 费用 `UNKNOWN`：保持 UNKNOWN，不归零、不 SETTLE。
- Prompt 完成状态 `UNKNOWN`：保持 UNKNOWN，旧 Operation 收敛为 FAILED，绝不升级为 SUCCEEDED。
- 文件写入结果：由 Worktree 实际 Git 状态、路径、SHA-256 与 base commit 独立证明。
- Session 是否存活：必须 CLOSED。
- DSH 进程：必须有 durable `AGENT_PROCESS_RECEIPT`，且独立进程检查为 `EXITED`。
- Worktree 未提交变更：只允许 Task 批准输出路径；拒绝删除、重命名与越界文件。

### C2. 自动收敛条件（全部满足才推进）

1. 原 DSH 进程确认退出。
2. 无其它存活写者 / 外来 Fence。
3. Session 已 CLOSED，且同一 workspace 没有其它 OPEN Session。
4. 原 Attempt/Generation 是当前 head，未被新 Generation 取代。
5. Worktree 身份、branch、base commit 可验证。
6. Git 变更只涉及批准路径，文件可读取并采集 SHA-256。
7. 无未确认文件副作用（删除/重命名/越界均阻断）。
8. 新 Attempt 由既有 `AttemptService` 创建，generation 合法。
9. 用户已通过配置显式批准 `APPROVED_LOCAL_PATCH_RECOVERY` 恢复类别。

任一事实无法证明 → 不自动释放，Task 保持阻塞，等待人工。

### C3. 收敛动作

- 记录 `AUTOMATIC_RECOVERY_DECISION` Evidence（含 policy、批准者、facts、hashes）。
- `OperationService.resolveAutomatic`：UNKNOWN → RECONCILING → FAILED，Reservation 保持 UNKNOWN。
- `AttemptService.failForRecovery`：UNKNOWN/DISPATCHING/RUNNING → FAILED。
- 仅释放属于该 Attempt 的 Writer Fence。
- Task：BLOCKED/FAILED/DISPATCHING/RUNNING → （必要时 BLOCKED）→ READY，使用既有 Core 状态机与 `retryAuthorized` facts。
- 新 Attempt 通过既有 `canResumeSettledWorktree` 附着同一 Worktree。
- Builder Context 增加已校验的 `WORKTREE_RESUME_SNAPSHOT`：真实 diff、文件 SHA-256、上一 Attempt 的失败检查、未处理 UNKNOWN 列表与明确“不要重做已有修改”的指令；不发送完整历史日志。

### C4. 定向测试（`tests/integration/phase4f-recovery.test.ts`）

5/5 通过：

- `4F-C1`：证据充分时自动收敛；Operation FAILED；Attempt FAILED；Task READY；Fence RELEASED；旧 Prompt 未重发；无关的付费 UNKNOWN 与 Reservation 保持 UNKNOWN。
- `4F-C5`：新 Attempt 收到真实 diff / path / previousAttemptId / “do not redo” 指令。
- `4F-C2`：进程仍 ALIVE → 不恢复。
- `4F-C3`：越界文件 → 不恢复。
- `4F-C4`：缺少进程证据或存在外来 Fence → 不恢复。

---

## D. 测试竞态的根因与结果

### D1. 已观察事件

Phase 4E 全量回归中曾各出现一次：

- `phase3b2a-continuation` 的 `waitIdle` 超时。
- `model-gateway` 的 `openai: missing retains unknown liability` 出现一次 `0 !== 1`。

### D2. 审计与修改

- 审计了测试端口分配（全部 `listen(0)`）、临时目录隔离、Timer/事件循环、Worker 退出、HTTP 完成与 Ledger 提交顺序、`waitIdle` 条件与清理逻辑。
- `model-gateway`：改为等待 durable 终态（Operation 终态，最多 2s 有界轮询），不再在潜在 in-flight commit 上立即断言；没有增加 sleep 掩盖业务失败。
- `phase3b2a-continuation`：等待“完成或永久 BLOCKED/FAILED”的真实终态，失败时输出每 Task 状态、reason 与 lastError；不会把永久阻塞伪装成超时。
- 没有修改任何业务断言来换取 PASS。

### D3. 复现与结果

- 3 轮并发压力（`phase3b2a-continuation` + `model-gateway` + `phase3b2a-dag-e2e`，并发度 4）：每轮 72/72 通过。
- 本轮 L3 首次全量运行以 1163/1164 暴露出一个**真实回归**：恢复 Attempt 的 `WORKTREE_RESUME_SNAPSHOT` 作为 required evidence 未先 `VERIFY`，被 Context Assembler 判为 `CONTEXT_INCOMPLETE`。该问题已修复（required evidence 先校验完整性），`phase3b3-recovery` 单独 1/1 通过，随后全量 **1164/1164** 通过。
- 最终收口的一次全量重跑中，新增的 egress “双请求独立预留”测试出现 1 次 502（旧断言未保留错误码）。随后 6 轮定向并发压力（含 3 个文件并发）未复现，且该失败的前后两次全量均为 1164/1164。该测试已补充响应体、Gateway 状态与 Operation 错误诊断。两次历史事件与该瞬时事件均记录为：**`FLAKE_ROOT_CAUSE_UNCONFIRMED`**。没有宣称已经完全解决；已通过终态等待、真实诊断与并发压力降低其隐蔽性。

---

## E. 真实运行时钟与执行环境

- 真实系统时钟，IANA `Asia/Shanghai`；夜间窗口 **22:00–07:00**，无 Fake Clock、无手动推进 Timer。
- 试运行目录：`D:\agentflow-night-sandbox\phase4f`；4D/4E 的 `D:\agentflow-night-sandbox\data` 完整保留且对沙箱账户新增 Deny。
- 独立 Windows 账户 `CodexSandboxOffline`，`CreateProcessWithLogonW(LOGON_WITH_PROFILE)` + Job Object（8 GiB/进程、16 GiB/Job、KILL_ON_JOB_CLOSE）。
- Provider Egress Gateway 仅绑定 `127.0.0.1`；上游只允许 `https://api-inference.modelscope.cn`；DSH 只持有临时网关凭证，真实 Provider Key 只存在于 Gateway/Host 进程环境。
- 每 Session 独立 DSH 子进程、独立 per-Attempt 网关凭证；Session 关闭时撤销凭证。
- NTFS 边界：phase4f 可写；用户 Home、SSH、sandbox secrets、`D:\project\QuantWorkbench`、4D/4E evidence 根目录均 `EPERM`。
- **残余风险（如实披露）**：`D:\project\AgentFlow Orchestrator` 仍保留显式的 `CodexSandboxUsers` Allow ACE，继承 Deny 被其覆盖，因此 Host 项目目录对该沙箱账户仍可读写；本轮已通过 `allowed_write_paths`、DSH 工具 allowlist（glob/read/edit/apply_patch）与 Patch 准入限制实际写入范围。这不是容器/VM 级隔离，`PRODUCTION_OS_SECURITY_NOT_VERIFIED` 继续有效。
- 边界证明：`D:\agentflow-night-sandbox\phase4f\data\boundary-proof.json`，`verified=true`，含上述 residual_risks。

## F. 实际项目、Plan 与审批

| 项目 | 值 |
|---|---|
| Project | `quant-core-night-4f` / `0d0dda22-7c24-4b6a-8719-82a74357a6c6` |
| Plan | `d693655a-5859-423d-a162-8df3b6a06987` |
| Approved PlanVersion | `5810029c-03f6-4551-b750-36137070ba7a` |
| 基线 | 干净 `quant-core-source` 副本，fresh Git repo，base `62874a7bedbeb527ab47d61d1d80078063c5265c` |
| 原项目 | `D:\project\QuantWorkbench\packages\quant_core`（未修改主分支） |
| 规划模型 | 真实 ModelScope `Qwen/Qwen3.8-27B` |
| Planner Usage | Input 5,517 / Output 9,486 / Cached 0（`PROVIDER_RESPONSE`） |
| 修订 / 警告 | 0 / 0 |
| 批准 | `human:phase4f-owner`，一次受信批准 |

真实 Planner 输出 2 个 Task（未按文件机械拆分）：

1. `add-canonical-risk-metrics` → `src/quant_core/metrics.py`
2. `add-reporting-metrics-snapshot` → `src/quant_core/reporting.py`，依赖 Task 1

Milestone：M1（Task 1）、M2（Task 2）、INTEGRATION（两个 Task）。

## G. M1 / M2 真实开发与 Artifact

### M1 — Canonical risk metrics

- Attempt 1（generation 1）：22:00:01 创建，22:06:05 SUCCEEDED。
- 真实 Qwen 首轮实现缺少 `profit_factor`；固定测试首次失败（exit 1，`profit_factor missing from canonical metrics`）。Reviewer REQUEST_CHANGES / PM→Builder 修复 1 轮后，固定测试 exit 0 通过。这是真实修复，不是伪造。
- Task commit `80bd39e0cee31a40303c91ed4ea36efb0461397f`，tree `50859d1b029ed65676dd0744bb6c2885c8b61fb2`。
- 实际 Diff：`src/quant_core/metrics.py` **+14 行**；新增 `profit_factor`（无亏损 None / 无盈利 0.0）与 `ulcer_index`。
- Artifact SHA-256：`d926cbac5102…`（完整值由 Acceptance/Integration Evidence 持有）。

### M2 — Reporting metrics snapshot

- Attempt 1（generation 1）：22:06:06 创建，22:14:50 SUCCEEDED；依赖 M1 已合入的 integration baseline。
- Task commit `151881efc6339686ca8392c12c1edd6936decb6b`，tree `dda6422a4965b1ba0f905984292e6cad3c0cd741`，parent `fdfd60fb4c486140c2098500f797a361d99eb1ba`（M1 合并点）。
- 实际 Diff：`src/quant_core/reporting.py` **+36 / -4 行**；新增 `_SNAPSHOT_KEYS`、`metrics_snapshot()`（JSON-safe，非有限值转 None），并用 `setdefault` 保证 equity canonical `profit_factor` 不被交易口径或 `extra_metrics` 覆盖。
- Artifact SHA-256：`c3cb7a53bbbb…`。
- 固定测试首轮通过（exit 0）。

### Integration

- M1 merge `fdfd60fb…`，M2 merge/integration head **`51d7a3691df23f90d325565b5e50014b6feeb5cf`**，integration tree `dda6422a…`。
- Integration check `CHECKS_PASSED`，exit 0；工作区无冲突、无未声明改动。

## H. Task / Milestone / Project 验收

| 层 | 结果 |
|---|---|
| Task M1 | COMPLETED + ACCEPTED，Acceptance `0934d5b0-4b3a-4f00-9d35-9e6b6542da3c`，snapshot `ebd36204…` |
| Task M2 | COMPLETED + ACCEPTED，Acceptance `9e207a8e-959c-4ba0-a6f6-4569830139ba`，snapshot `c20d106a…` |
| M1 Milestone | **ACCEPTED** |
| M2 Milestone | **ACCEPTED** |
| INTEGRATION Milestone | **ACCEPTED** |
| Integration | **ACCEPTED**（head `51d7a369…`，tree `dda6422a…`） |
| Project | **READY_FOR_HUMAN_ACCEPTANCE** |
| Formal receipts | integration、M1、M2、INTEGRATION、project 共 5 条，均绑定 snapshot `4b4ce8fa137c…` |
| Reviewer | 3 条可见 REVIEW_REPORT 均为 `PASS` |
| ExecutionGate | 三次 Task Gate 提交：M1 初始 MANUAL_REVIEW_REQUIRED → REJECTED → ACCEPTED；M2 初始 MANUAL_REVIEW_REQUIRED → ACCEPTED |

人工最终批准仍待用户完成，系统未代替人工批准。

## I. 人工介入数量与原因

运行期间（22:00–22:15）：**0**。

- 人工逐 Task Prompt：**0**（3 次 Builder Dispatch 全部由 TaskContinuationDriver 自动完成）。
- 异常人工处理：0。
- 手工 Fence 释放：0（Formal Verifier Fence 由 Batch B 自动释放）。
- 人工 retry / reconcile-agent / cancel-prepared：0。
- 人工修改源码：0。
- 最终人工验收：仍待用户执行（设计如此）。

运行前准备（不计入运行期人工介入，但如实记录）：

- 1 次 Plan 批准（阶段要求的受信人工批准）。
- 1 次 Project Start（Host 进程启动后等待 22:00 窗口）。
- 预窗口共 3 次 Host 进程启动（其中 2 次为无任务的窗口前重启）：第一次因沙箱 Git `safe.directory` 配置缺失启动失败（无 Task/Attempt/Session）；补配置后启动；随后为让状态报告包含 `recovery` 字段做了一次无任务的 stop/resume 重启；最终在 21:16:19 启动并等待 22:00。

## J. Session、Fence、Operation 与 UNKNOWN 终态

| 项 | 终态 |
|---|---|
| Sessions | 3，全部 CLOSED；OPEN **0** |
| Agent Dispatches | 3，全部 SETTLED，0 UNKNOWN |
| Operations | 36 SUCCEEDED（33 MODEL_INVOCATION + 3 AGENT_DISPATCH）；UNKNOWN/MANUAL_REVIEW/RECONCILING **0** |
| Reservations | 33 SETTLED；UNKNOWN/HELD **0** |
| Writer Fences | 两个 Task Worktree 均 RELEASED |
| Formal Verifier Fence | `fake-acceptance/60649ff4…`，generation 2，**RELEASED**（自动 settle，evidence `FORMAL_FENCE_SETTLEMENT`） |
| Human Actions | 0 |
| Evidence | 335 条，逐条重新校验 SHA-256/大小，335/335 通过，0 损坏 |
| Worktree 残留 | 无未提交改动；Host Worktree/Integration 均为 clean |

本轮没有自然发生 Provider 超时、UNKNOWN、写后断连或窗口内 Host 崩溃，因此 **0 次自动恢复、0 次 UNKNOWN**。这些异常路径由 Batch A/B/C 的 L1/L2 定向测试与 4E 的真实 UNKNOWN 事件覆盖，而不是由本轮夜间运行触发。

## K. Provider 请求、Token 与费用

| 项 | 值 |
|---|---|
| Builder Egress 请求 | 28 requests / 28 results |
| Input / Output / Cached | 759,405 / 38,810 / 491,904 |
| Usage 来源 | 28/28 `PROVIDER_RESPONSE`，0 缺失 |
| M1 子计 | 14 requests，363,969 / 15,292 / 221,824 |
| M2 子计 | 14 requests，395,436 / 23,518 / 270,080 |
| Planner | 5,517 / 9,486 / 0（Project 级 Operation） |
| PM / Reviewer | 本地确定性 Host，4 次调用，各 10/5 tokens；不是真实付费 Provider |
| MODEL_INVOCATION 归属 | 28 次 Builder Egress + 4 次本地 PM/Reviewer + 1 次真实 Planner = 33 |
| Ledger | 33 RESERVE / 33 SETTLE，0 UNKNOWN |
| 价格 | ModelScope 免费额度，`FREE_TIER_NO_METERED_PRICE`，0 货币单位 |
| 真实账单 | **未核对**；`REAL_BILLING_RECONCILIATION_PENDING` |
| 夜间折扣 | 未声明；免费 Provider 无真实分时价格证据 |

Builder Egress 的 28 条 Operation 精确归属到 Task/Attempt/Session（M1 与 M2 各 14 条，无串账）；它们没有写入 Role 级 `roleId`，因此在成本报告中显示为零成本的 `UNATTRIBUTED` 单位，而不是虚构 Role 费用。

## L. 与 4D / 4E 可比的效率数据

| 指标 | 4D M2 | 4E M2 | 4F M2 |
|---|---|---|---|
| Attempts | 8 | 3 | **1** |
| Provider requests | 33（整轮） | 22 | **14（M2）** |
| Input / Output / Cached | 707,253 / 58,009 / 237,312（整轮） | 551,435 / 41,068 / 265,728 | 395,436 / 23,518 / 270,080 |
| 真实 Artifact | 0 | 1 | 1 |
| 正式 Task Acceptance | 无 | 有 | 有 |
| max_tokens Continuation | 4 | 0 | 0 |
| 人工恢复 | 多次 | 3 次 Attempt + 人工 reconcile/release | 0 |

| 指标 | 4F M1 | 4F 合计 |
|---|---|---|
| Attempts | 1（含 1 轮真实修复） | 2 |
| Provider requests | 14 | 28 |
| Input / Output / Cached | 363,969 / 15,292 / 221,824 | 759,405 / 38,810 / 491,904 |
| 真实 Artifact | 1 | 2 |
| 有效运行时间 | 22:00:01–22:06:05（6m04s） | 22:00–22:14:59（14m59s） |

- 4F M1 首轮固定测试真实失败后修复通过；没有为了提高首次通过率而放宽验收。
- 4F M2 首轮通过；这不能单独证明模型能力提升，只是本轮真实结果。
- 4F 的“无效等待”显著减少：0 次 900s Prompt 等待、0 UNKNOWN、0 Continuation；但仍可能出现更长任务，因此不把本轮数字当作固定性能承诺。
- MONITOR_ONLY 保持生效；没有任意金额/Token/Turn 阈值阻止正常获授权工作。

## M. L1 / L2 / L3 与 Migration

### L1 定向测试

- `egress-gateway`：19/19。
- `phase4f-recovery`：5/5。
- `phase3b1-final-mini`：2/2。
- `phase3b2a-dag-e2e`、`phase3b2b-integration`、`phase3b3-recovery`：通过。
- 并发压力：3 轮 × 72/72。

### L3 全量回归

- `npm run build`：通过。
- `npm run typecheck`：通过。
- `npm test`：最终 **1164/1164 PASS**，0 fail / 0 cancelled / 0 skipped，约 217s，并发度 4。
- 新增 12 项 4F 定向测试；原 1152 项全部保留。
- 收口期间的一次瞬时 502 已按 Batch D 规则披露为 `FLAKE_ROOT_CAUSE_UNCONFIRMED`；失败前后两次完整回归均为 1164/1164。

### Migration / Hash

- 未新增或修改 Migration；Migration 001–011 保持不变。
- 011 的 FK 顺序/checksum 保护继续在全量测试中执行。

## N. 未完成的生产能力

- 仍为受控试运行，不是生产发布。
- `REAL_BILLING_RECONCILIATION_PENDING`
- `PRODUCTION_OS_SECURITY_NOT_VERIFIED`
  - 无容器/VM 沙箱、无网络 ACL 证明；Job Object + 独立账户 + NTFS 只是受控边界。
  - `D:\project\AgentFlow Orchestrator` 的显式 sandbox 组 Allow ACE 覆盖了继承 Deny，Host 项目目录仍可被该账户读写（已披露）；实际写入受 `allowed_write_paths` 与 DSH 工具准入限制。
- `HUMAN_IDENTITY_AUTH_NOT_VERIFIED`
- `REAL_DISCOUNT_SAVINGS_NOT_VERIFIED`
- 运行产物 `night-report.md` 的 Delivery 段显示 `Integration/Formal/Project: UNKNOWN`，原因是 Host harness 调用 `CostReportService` 时未传入 delivery facts；持久 Formal Receipt、Milestone 与 Project 状态均为 ACCEPTED/READY（本报告以数据库回执为准）。这是报告渲染缺陷，不是验收状态缺陷，列入下一阶段修复。
- Builder Egress 调用未写 Role 级 `roleId`，只在 Task/Attempt/Session 维度归属；成本报告因此出现零成本 `UNATTRIBUTED` 单位。没有跨 Task 串账，也没有虚构费用。

## O. 下一阶段建议

1. 生产隔离：容器/VM 或独立主机、网络 allowlist、Provider 账单对账、操作者身份认证。
2. 修复 nightly cost markdown 的 delivery facts 注入，并补齐 Builder Egress 的 Role 归属。
3. 继续验证多夜间、长任务、Provider 限流与真实计费窗口；不要把 4F 的 15 分钟样本当作长期 SLA。
4. 保持 `apply_patch` update-only、approved outputs、patch-admission 与 4F 的自动恢复 fail-closed 规则。
5. 对自动化恢复增加运维可观测面板/CLI 摘要（只读取持久状态，不新增第二套状态机）。

---

## PASS 标准核对

| # | 标准 | 结果 |
|---|---|---|
| 1 | Provider 超时和 Abort 具有可靠状态语义 | PASS（A1–A6） |
| 2 | 已发送 UNKNOWN 请求不盲重发 | PASS（A1/A4/A5；夜间 0 UNKNOWN） |
| 3 | 不确定 Provider 费用不自动归零 | PASS（A6、C1） |
| 4 | 无主 Socket 和已终止进程资源可信收敛 | PASS（A1/A2/A4/A5、C） |
| 5 | 正常 Formal 完成后 Verifier Fence 自动安全释放 | PASS（夜间 real run：RELEASED，无需 CLI） |
| 6 | 异常 Formal 不会错误释放 Fence | PASS（B：blocker → QUARANTINE） |
| 7 | 有充分证据的本地 Patch 恢复可自动完成 | PASS（C1/C5） |
| 8 | 无法确认副作用时仍 Fail-Closed | PASS（C2–C4） |
| 9 | 并发测试竞态修复或如实披露 | PASS（3×72 压力通过；历史事件 `FLAKE_ROOT_CAUSE_UNCONFIRMED`） |
| 10 | 不创建新的 Task/Agent 框架 | PASS |
| 11 | 不降低 Plan、Tool Permission、Workspace 与 Gate 边界 | PASS |
| 12 | 真实系统时间和夜间窗口 | PASS（Asia/Shanghai 22:00–22:15） |
| 13 | 真实模型规划、开发、测试和集成 | PASS（Planner + Builder 真实 Qwen；PM/Reviewer 为既有本地确定性 Host） |
| 14 | 一次批准、一次 Project Start | PASS（1 次 Plan 批准；1 次运行启动；预窗口重启无 Task） |
| 15 | M1 与 M2 均实际交付 | PASS（commit/diff/artifact） |
| 16 | 所有 Formal Milestone ACCEPTED | PASS（M1/M2/INTEGRATION） |
| 17 | Project READY_FOR_HUMAN_ACCEPTANCE | PASS |
| 18 | 正常开发无需人工逐 Task 下发 Prompt | PASS（0 Human Action、0 逐 Task Prompt） |
| 19 | Usage、成本和 UNKNOWN 准确归属 | PASS（28/28 Provider usage；0 UNKNOWN；免费额度 0 成本；Builder 归属 Task/Attempt/Session，未写 Role） |
| 20 | 全量回归通过 | PASS（1164/1164） |
| 21 | 不宣称未经验证的生产安全和真实价格折扣 | PASS |

---

## 最终回答

**AgentFlow 是否已经能够在真实夜间环境下，一次批准后完成多 Milestone 的软件开发，并且当执行出现超时、局部代码副作用或 Host 恢复时，不需要人工反复协调即可安全推进？**

**是（受控试运行范围内）。**

- 本轮使用真实系统时钟、独立 Windows 沙箱账户、Job Object、受限 NTFS 边界、受控 Egress Gateway 与真实 ModelScope Qwen；一次 Plan 批准、一次 Project Start 后，TaskContinuationDriver 自主完成了 2 个 Task、3 次真实 DSH Builder Dispatch、M1/M2 两个 Milestone、Git Integration 与正式 Project 技术验收。
- M1 与 M2 均真实交付并通过固定测试；M1 经历一次真实失败→修复→通过，M2 首轮通过；Integration、M1、M2、INTEGRATION 正式 ACCEPTED，Project 达到 `READY_FOR_HUMAN_ACCEPTANCE`。
- 运行期 0 人工逐 Task Prompt、0 Human Action、0 手工 Fence 释放、0 UNKNOWN、0 未结算 Reservation；Formal Verifier Fence 正常完成后自动释放。
- 超时、取消、UNKNOWN、局部 Patch 副作用与 Host 恢复路径由 Batch A/B/C 的 L1/L2 定向测试与 4E 的真实事故覆盖；4F 本轮夜间运行未自然触发这些异常，因此不宣称本轮端到端复现了异常恢复，只宣称其规则、测试与自动收敛路径已被验证。
- 本轮结果不自动升级为生产无人值守信任：容器/VM 隔离、网络 ACL、身份认证、真实账单对账、Host 项目目录 ACL 残余风险与长期多夜可靠性仍需后续验证。

