# PHASE 5A — AgentFlow Orchestrator 独立架构、安全与运行可靠性审计

审计角色：独立工程审计（只读）
审计对象：`D:\project\AgentFlow Orchestrator`
审计时间：2026-11-12 23:20–23:45（Asia/Shanghai）
审计方式：源码阅读 + 持久化数据只读查询 + OS ACL/用户检查 + 定向并发测试；未修改生产源码、未新增 Migration、未解除任何 Fence、未发起付费 Provider 请求。

> 本报告不采信 Phase 4F 的 PASS 结论。4F 报告仅作为线索；以下结论均尽量绑定到实际代码、SQLite 行、Evidence blob、Git 状态或 OS ACL。
> 本审计未能取得 AgentFlow 自身的 Git commit 基线（项目根目录不是 Git 仓库，`git rev-parse HEAD` 返回 `fatal: not a git repository`）。这是一个可追溯性缺陷，见 §A。

---

## A. 审计环境与 Commit 基线

| 项 | 值 |
|---|---|
| OS | Microsoft Windows 11 家庭版，Build 26200 |
| Node | v24.22.1（满足 `package.json` 的 `>=24.22.1 <25`） |
| 审计时工作目录 | `D:\project\AgentFlow Orchestrator` |
| AgentFlow 源码基线 | **无 Git 仓库/无 commit 基线**；只能以当前工作树 + `dist/` 构建产物为审计对象 |
| 受控运行证据 | `D:\agentflow-night-sandbox\phase4f\data\night.db`、`boundary-proof.json`、`night-report.json/.md`、`host-4f.log`、`token-probe.json` |
| 迁移 | `night.db` 中 Migration 001–011 全部存在，checksum 完整；`PRAGMA integrity_check = ok`；`PRAGMA foreign_key_check = []`；WAL 模式 |
| 测试基线 | `.test-data/latest-tests.tap`：`# tests 1164 / pass 1164 / fail 0 / skipped 0` |
| 审计产生的只读测试 | 3 文件并发压力 3 轮（egress-gateway + model-gateway + phase3b2a-continuation），第 3 轮复现 1 个失败；详见 §H |

**结论 A：** 当前工作树可通过测试与持久化证据审计，但缺少 Host 自身的 VCS 基线，无法把“当前源码”与 4F 报告所述版本做密码学绑定；这对生产审计是可追溯性 P2，而非运行缺陷。

---

## B. 真实架构及执行链

以实际代码为准，4F 夜间运行的执行链如下：

```
CLI / night-dev-host (tests/live/night-dev-host.ts)
  └─ composeRuntimeHost (src/application/runtime-host.ts:93-229)
       ├─ TaskContinuationDriver (src/application/autonomy/continuation.ts:285-336)
       │    ├─ AttemptService.create (READY + CAS + generation)
       │    ├─ GitWorktreeService.provision / resumeSnapshot
       │    ├─ AgentOrchestrator.createSession → SessionProcessAdapter → 独立 DSH 子进程
       │    ├─ AgentOrchestrator.dispatch: Operation PREPARED → Writer Fence → Dispatch
       │    ├─ ExecutionGate: contract + evidence + TEST_REPORT + Reviewer + quiescence
       │    ├─ GitIntegrationCoordinator: merge accepted commits → integration checks
       │    └─ FakeAcceptanceProofHost / FakeFormalAcceptance (TEST_ONLY)
       ├─ ProviderEgressGateway (127.0.0.1, 固定 upstream, per-Attempt 凭证)
       ├─ ModelGateway / PlanningInvocationService（Host 自有模型调用）
       └─ SQLite（Task/Attempt/Operation/Reservation/Ledger/Fence/Evidence 元数据）
```

关键事实（均经源码核对）：

1. **执行链是真实纵向链**：Builder 的模型请求确实经过 DSH → 本地 Egress Gateway → `https://api-inference.modelscope.cn`；28 条 `PROVIDER_EGRESS_REQUEST` + 28 条 `PROVIDER_EGRESS_RESULT`，Usage 全部 `PROVIDER_RESPONSE`，0 UNKNOWN。
2. **验收不是只看模型文本**：Task Gate 会读取 `FILE_ARTIFACT`、`TEST_REPORT`、`REVIEW_REPORT`、`AGENT_EXECUTION_LOG(quiescent)`，并要求测试 `snapshotDigest` 与当前结果集一致（`src/application/execution/gate.ts:108-118`）。
3. **测试由 Host 真实执行**：`pinned-test-v1-<sha256>` 通过文件字节 hash 选中受保护测试，`spawnSync(process.execPath, ['--test', ...])` 运行，exit code 进入 `TEST_REPORT`（`src/application/autonomy/checks.ts:41-54`；`continuation.ts:471`）。
4. **但 Reviewer 与 Formal Verifier 不是生产组件**：
   - Reviewer 在 4F 夜间 Host 中由本地确定性 fixture 提供，`reviewModeByTask` 默认/配置为 `pass`（`tests/live/night-dev-host.ts:121`；`tests/fixtures/phase4c1-model-servers.ts:247-273`）。
   - Formal Acceptance 使用 `FakeAcceptanceProofHost` / `FakeFormalAcceptance`，trust scope 明确限定为 `TEST_ONLY_FAKE_HOST | LOCAL_PROVIDER_TEST | FREE_PROVIDER_TEST`，没有 production scope（`src/application/delivery/formal-fake.ts:8-13`；`src/application/delivery/fake-host-proof.ts:19-33`）。
5. **4F 的“真实夜间 Host”是 `tests/live/night-dev-host.ts`**，不是 `src/main.ts` 的生产入口。它组合了真实控制面模块，但 Host 层是测试 harness，Formal scope 为 `FREE_PROVIDER_TEST`（`night-dev-host.ts:203-209`）。

---

## C. 安全与 OS 权限审计（最高优先级）

### C1. Windows 账户、组与 Job Object

| 事实 | 证据 |
|---|---|
| 4F 运行账户为 `CodexSandboxOffline`，不是管理员 | `night-supervisor-4f.json`（`account: offline`）；`net localgroup Administrators` 仅 `Administrator`、`rau12`；`CodexSandboxOffline` 在 `Users` 组 |
| `CodexSandboxUsers` 组同时包含 `CodexSandboxOffline` 与 `CodexSandboxOnline` | `Get-LocalGroupMember` |
| 使用 `CreateProcessWithLogonW(LOGON_WITH_PROFILE)` 启动 Host | `D:\agentflow-night-sandbox\phase4f\sandbox-supervisor.ps1:31-61` |
| Job Object 限制 8 GiB/进程、16 GiB/Job，`KILL_ON_JOB_CLOSE` | 同上 L47-56；Host 退出/崩溃后 supervisor 关闭 Job，子进程树被杀 |
| 真实 Provider Key 不在 DSH 子进程环境 | `stdio-peer.ts:39-54` 仅透传 SYSTEMROOT/WINDIR/TEMP/TMP/PATH/COMSPEC/PATHEXT；DSH 仅获得 `AGENTFLOW_EGRESS_KEY`（per-Attempt 网关凭证，`night-dev-host.ts:186`） |

### C2. ACL 与有效权限（实际测量）

| 路径 | 关键 ACE | 判断 |
|---|---|---|
| `D:\project\AgentFlow Orchestrator` | `CodexSandboxOffline: Deny FullControl`（显式、非继承）；`CodexSandboxUsers: Allow Modify`（显式）；两个**无法解析的 SID** `Allow Modify`；`Authenticated Users: Allow Modify`（继承） | 当前 Offline 账户被显式 Deny；但组 Allow 仍在，任何加入该组的沙箱账户都获得 Modify；两个孤儿 SID 是 ACL 卫生问题 |
| `D:\project` | `CodexSandboxOffline: Deny FullControl`（显式）；`Authenticated Users: Modify` | Offline 对 `D:\project` 全部子树（含 `QuantWorkbench`）被 Deny |
| `D:\agentflow-night-sandbox\data`（4D/4E 证据根） | `CodexSandboxOffline: Deny FullControl`（显式）；同时有继承的 `Allow FullControl`；`BUILTIN\Users: FullControl` | Offline 被 Deny；但 `CodexSandboxOnline` 不在 Deny 内，会经 Users 获得 FullControl |
| `C:\Users\rau12`、`C:\Users\rau12\.ssh` | 没有沙箱账户 ACE；仅 SYSTEM/Administrators/rau12 | 边界探针 `DENY:EPERM`，符合预期 |
| `D:\project\QuantWorkbench` | 继承 Offline Deny；`Authenticated Users: Modify` | Offline `DENY:EPERM`，符合预期 |

**关键历史证据（4F 运行时边界）：**

- `boundary-proof.json`（`observedAt = 2026-11-12T13:03:52Z` = 21:03:52 本地，Host 于 21:16:19 启动）明确记录：
  - `host_project_read: ALLOW`
  - `host_project_write: ALLOW`
- `token-probe.json` 同样记录 `hostProjectWrite: ALLOW`；`token-probe.js:8-9` 直接读 `package.json` 并写 `__token-probe.txt`。
- `__token-probe.txt` 实际存在于 Host 源码根目录，**Owner = `思是\CodexSandboxOffline`**，创建时间 20:56:09（Host 启动前）。这是 OS 层面的写成功证据，而非仅应用层声明。
- 4F 报告自己承认：`D:\project\AgentFlow Orchestrator` 仍保留 `CodexSandboxUsers` 显式 Allow ACE，继承 Deny 被其覆盖（`docs/PHASE_4F_REPORT.md:161`、`:331`）。

**时间线判断：** 当前 ACL 中的 `CodexSandboxOffline: Deny FullControl` 是后来添加的（token-probe 与 boundary-proof 时刻仍为 ALLOW；4F 报告完成时仍把该目录列为可读写残余风险）。本审计无法证明该 Deny 在 4F 运行期间存在；因此不能把“当前 ACL”当作“4F 运行时的有效边界”。

### C3. 应用层写边界与 OS 边界

- `allowed_write_paths`、`apply_patch` 准入、DSH 工具 allowlist 均为**应用层**控制：
  - `src/domain/agents/live-execution.ts:213-289`：未知工具/MCP 一律拒绝；写路径必须在 workspace 内；`apply_patch` 在副作用前解析并准入。
  - `src/domain/agents/patch-admission.ts:141-170`：只允许 `Update File`；拒绝绝对路径、`..`、symlink、Add/Delete/Move、越界文件；hunk 必须唯一。
  - 4F Evidence 中可见一次绝对路径 `apply_patch` 被 `PATCH_PATH_DENIED` 拒绝，随后相对路径被允许（`AGENT_PERMISSION_DECISION` blob）。
- 这些控制**不能替代 OS 权限**：模型若通过任何未经 permission prompt 的工具/路径执行写入，OS ACL 是最后边界。当前证据显示 read 工具没有产生 permission decision（只有 3 条 apply_patch 决策），说明读路径主要依赖 OS ACL；而 4F 期间 Host 项目是可读写的。

### C4. 凭据与网络出口

- Egress Gateway 仅绑定 `127.0.0.1`（`src/application/providers/egress-gateway.ts:186`），只接受 `POST` 到固定 `adapter.apiPath`（`:286`），模型必须等于批准模型（`:294`），上游固定 origin 且 `redirect: 'error'`（`:452`），不能作为任意 URL 代理。
- 认证使用 per-Attempt token 的 SHA-256 与 `timingSafeEqual`（`:218-231`）；凭证在 Session CLOSED 时撤销（`night-dev-host.ts:187`；`egress-gateway.ts:205-215`）。
- 真实 Provider Key 只在 Gateway/Host 进程环境读取（`egress-gateway.ts:532-536`）；DSH 子进程 env 白名单不透传（`stdio-peer.ts:39-54`）。
- 未在仓库中发现真实 Key：对 `.npmrc`、配置、`.test-data`、`data/` 的只读扫描只命中测试 fixture 的 dummy secret；`.npmrc` 无 `_authToken`。此项**未发现凭据泄露**。
- 但 DSH 的读取范围在 4F 中是整个 `phase4f` 目录（`allowed_paths: [config.directory]`，`night-dev-host.ts:140`），不是仅 Task Worktree；读路径检查只在 permission prompt 时执行。若 OS 允许，模型可读取控制 DB、Evidence、日志与 DSH home。

### C5. 结论：C 范围

**已验证的 OS 边界：**
- 用户 Home、`.ssh`、sandbox secrets、`QuantWorkbench`、4D/4E 证据根：4F 探针 `EPERM`；ACL 有对应 Deny。
- 独立账户 + Job Object：Host 崩溃/退出时子进程树随 Job 关闭。
- DSH 子进程不继承 Provider Key；网关只监听 loopback 且固定上游。

**仅由应用层实现的边界：**
- 写路径、Patch 准入、工具 allowlist、Egress 模型/路径/凭证。
- 任务级写范围（4F 是两 Task 输出并集，不是 per-Task）。
- 读范围（4F 是整个 phase4f）。

**当前能否无人值守：不能按生产标准无人值守。** 4F 运行时 Host 源码根可读写已被 OS 证据证明；当前针对 `CodexSandboxOffline` 的 Deny 是账户级补丁，组 Allow 与孤儿 SID 仍在，且没有以运行时账户重新做有效权限探针。

---

## D. 运行状态机与 Recovery

### D1. 已核实为正确的部分

| 问题 | 结论 | 证据 |
|---|---|---|
| 同一 Task 重复启动 | 受控：Attempt 创建使用稳定 key + READY + CAS + `ATTEMPT_ALREADY_ACTIVE` | `src/application/execution/attempts.ts:12-28` |
| 同一 Operation 重复发送 | 受控：`kernel.once('dispatch-begin')` + 状态必须 PREPARED + dispatchToken CAS；第二次只能返回已终态或 `DISPATCH_ALREADY_HANDLED` | `src/application/execution/operations.ts:127-181` |
| Fence 先于发送 | 是：Operation 先落库 → `assertCurrentAttempt` → `acquireWriterLease` → 创建 Dispatch → 发送；失败时 `cancelPrepared` | `src/application/agents/orchestrator.ts:291-346`；`sendPrepared` L367-399 |
| Fence 释放 | 只在 Operation 已结算 + Session CLOSED 时释放；否则保留/Quarantine | `orchestrator.ts:87-118` |
| Host 重启 | 夜间 harness 关闭孤儿 Session（标记 `HOST_RESTART_ORPHAN_CLOSED`，不重放 Prompt）；Formal HELD → QUARANTINED；Writer 残留按规则收敛 | `tests/live/night-dev-host.ts:241-259`；`fake-host-proof.ts:34-37`；`orchestrator.ts:121-140` |
| UNKNOWN 自动恢复 | 仅 `UNKNOWN/MANUAL_REVIEW` + 受信 `AUTOMATIC_RECOVERY_DECISION` + provider/fingerprint 匹配 → `RECONCILING → FAILED`；Reservation 保持 UNKNOWN | `operations.ts:301-320` |
| 恢复前置事实 | 旧进程 `EXITED`、Session CLOSED、无其他 OPEN Session、Worktree binding/branch/base 匹配、无外来 Writer、仅批准输出路径、无删除/重命名、SHA-256 | `src/application/agents/recovery.ts:111-167` |
| 旧 Generation | per-Attempt 凭证绑定 generation；Attempt 必须 active；Fence owner 含 generation | `egress-gateway.ts:380-395`；`writer-fence.ts:30-41` |
| Worktree 基线/脏状态 | 创建/附着/复用均校验 repo identity、branch、HEAD=base；`commitResult` 校验 parent=base、拒绝未声明路径 | `src/application/workspace/worktrees.ts:117-180`、`:221-257`、`:185-202` |
| 验收后旧事件重放 | Gate 检查 Attempt 是否为 current head；旧结果只作历史 | `gate.ts:32-34`；`kernel.active` |
| Timer/事件 | EventEngine 有 LEASED + leaseToken + 过期恢复；未见无条件重放 | `src/application/events/engine.ts:59-73`、`:208-223` |

### D2. 发现的状态机风险

**D2-1（P1，代码路径已确认，未双 Host 实测复现）：缺少 Host 级单一所有权。**

- `composeRuntimeHost` 没有 Host lease；`TaskContinuationDriver` 由 250ms 定时器驱动（`continuation.ts:955-974`），两个 Host 可以同时对同一 DB `pump()`。
- 夜间 harness 有 PID 文件锁（`night-dev-host.ts:72-93`），但这只保护 `night-dev-host.ts`，不是通用 Host 能力。
- 具体干扰路径：
  1. Host A 已调用 `createSession`，Session 行存在但仍是 `CREATING`（`orchestrator.ts:184-197`）。
  2. Host B 用同一 `creationKey` 拿到该行，`ensureBuilderSession` 继续用 `session.externalSessionId!`（此时为 null）调用 `attempts.start`，`Text.parse(null)` 抛错（`continuation.ts:488-497`）。
  3. `pump()` 将错误归类为 `BLOCKED`，调用 `block()`；`block()` 会找到当前 head attempt，若状态为 DISPATCHING/RUNNING/REVIEW 就直接 `moveIn(..., 'FAILED')` 并关闭该 Session（`continuation.ts:326-329`、`:937-950`）。
  4. 结果：Host B 可以失败掉 Host A 正在执行的 Attempt，并关闭其 DSH Session，而它并不拥有该 Attempt。
- 这不是“重复计费”，但属于跨 Host 状态破坏/执行干扰。生产必须先实现 Host 级 lease，或让 `block()` 校验 attempt 的 execution owner 是否属于本 Host。

**D2-2（P2，语义/可观测性）：PAUSE 不中止在途模型请求。**

- `PAUSE_REQUESTED` 只 `continuation.stop()` 并最多等 120s（`night-dev-host.ts:314-317`）；只有 `STOP_REQUESTED` 才 `egress.cancelLive('HOST_CANCELLED')`（`:303-308`）。
- `stop()` 只是 `this.active = false`（`continuation.ts:193-194`）；当前 `pump()` 的 `executeTask`/DSH 会话仍可继续产生 MODEL_INVOCATION，直到当前 Prompt 结束或 Gate 拒绝。
- 如果“暂停”意味着立即停止新的 Provider 调用，当前实现不符合；如果“暂停”是“drain 当前 Task”，则必须在 status/文档中明确，并把状态显示为 `DRAINING` 而不是 `PAUSED`。

**D2-3（P2，可观测性）：`resolveAutomatic` 与恢复证据正确，但 `block()` 的失败归因过于宽泛。**

- 任一 `BLOCKED` outcome 都会尝试把 head attempt 置 FAILED；这与 D2-1 叠加时危险。至少应区分“本 Host 启动的 Attempt”与“其他 Host/其他 generation 的 Attempt”。

### D3. 结论：D 范围

- **单 Host 顺序运行**：状态机、Fence、UNKNOWN、Recovery 设计总体 fail-closed，证据充分。
- **并发 Host**：没有生产级单一所有权；存在 D2-1 干扰路径。不能把 4D 的“10 次重启无重复派发”当作“多 Host 并发安全”的证据。
- **Pause**：只能保证不启动新 Task；不能保证在途模型请求立即停止。

---

## E. Provider、Usage 与 Ledger

### E1. 实际 4F 数据（直接查询 `night.db`）

| 项 | 值 |
|---|---|
| `MODEL_INVOCATION` | 33 条，全部 SUCCEEDED，0 UNKNOWN |
| 其中 Builder Egress | 28 条；`executionRoleId = null`；按 Attempt 精确归属 M1=14、M2=14 |
| 其中 Planner | 1 条，role=planner，project 级 |
| 其中本地 PM/Reviewer | 4 条，role=pm/reviewer，`provider='provider'`，`modelId='["modelscope","Qwen/Qwen3.8-27B"]'` |
| Reservations | 33 条全部 SETTLED，0 UNKNOWN/HELD |
| Ledger | 33 RESERVE + 33 SETTLE；28 条 Builder SETTLE 的 `roleId` 为空 |
| Usage | 28/28 Egress 为 `PROVIDER_RESPONSE`；价格 `FREE_TIER_NO_METERED_PRICE`，actualCost=0 |
| 真实账单 | 未核对；0 不等于厂商真实免费/账单，报告已标注非真实账单 |

### E2. 已核实为正确的部分

- **预算先于发送**：Egress 在 `operations.prepare` 后、`dispatch` 前 `budget.reserve`（`egress-gateway.ts:306-317`）；Planner 同样先 `prepareProject` + `reserve` 再 dispatch（`planning-invocation.ts:108-120`）。
- **UNKNOWN 不归零**：`markUnknownIn` 仅把 Reservation 置 UNKNOWN 并追加 UNKNOWN Ledger，不写 actualCost=0（`budget.ts:149-161`）。
- **结算证据可信**：`settle` 要求 `MODEL_USAGE_RECORD` + `PROVIDER_CONFIRMATION/RUNTIME_OBSERVATION/HUMAN_CONFIRMATION` + provider/model/reservation/usage hash 全部匹配（`budget.ts:163-191`）。
- **未发送释放**：`releaseUnsent` 要求 `CONFIRMED_NOT_SENT` 且 operation 已 CANCELLED（`budget.ts:194-211`）。
- **超时/断开语义**：首响应超时、流空闲、总超时、客户端断开、Host cancel 都区分 `FAILED/PRE_SEND` 与 `UNKNOWN`；已发送请求不自动重发（`egress-gateway.ts:436-530`）。
- **Provider Request ID**：`provider_request_id_source` 区分 `RESPONSE_HEADER` / `RESPONSE_BODY_ID` / `UNAVAILABLE`（`egress-gateway.ts:362-364`）。
- **MONITOR_ONLY**：`checkCaps` 直接允许，不因任意 Requests/Tokens/Cost 阈值阻断；`LIMIT_ENFORCED` 路径仍存在（`:409-433`）。
- **DSH 请求不绕过 Gateway**：4F overlay 的 `baseURL=http://127.0.0.1:7257/v1`、`apiKeyEnv=AGENTFLOW_EGRESS_KEY`、`x-agentflow-egress-run` 固定；web/subagent/pwsh/bash/skill 等工具禁用（`acp-egress-modelscope.patch.yml`）。
- **Planner**：使用独立 `PlanningInvocationService`，走 ModelGateway/Operation/Budget，但**直连批准上游**，不经过 Egress Gateway（`night-dev-setup.ts:92-97`）。这是 Host 可信代码调用，不是模型可控调用，但与 DSH 的 egress 策略不一致（P2）。

### E3. 已确认的缺陷

**E3-1（P2）：Builder Egress Role 归属缺失。**

- `EgressGateway` 的 `operations.prepare` 只传 `attemptId`，没有 `executionRoleId`/`invocationId`（`egress-gateway.ts:306-310`）。
- `BudgetService` 写 Ledger 时仅在 `op.executionRoleId` 存在时写 `roleId`（`budget.ts:139`、`:160`、`:180`）。
- 结果：28 条 Builder Egress SETTLE 的 `roleId` 为空，CostReport 将它们归入 `UNATTRIBUTED`（`cost-report.ts:73-79`）。
- 影响：不是漏账（Task/Attempt 归属正确），而是 Role 维度成本失真；若换成付费 Provider，Builder 成本会全部落到 `UNATTRIBUTED`。

**E3-2（P2）：本地 PM/Reviewer 模型标识被写成 JSON 数组字符串。**

- `agent_profiles.defaultModel = "[\"modelscope\",\"Qwen/Qwen3.8-27B\"]"`（DB 实测）；来源为 `night-dev-host.ts:196-197` 把 `approved_model_value` 直接作为 `provider_model_id`，而 `approved_model_value` 本身是 `["provider","model"]` 字符串（`night-dev-setup.ts:64`、`night-dev-host.ts:139`）。
- 结果：`budget_ledger_entries.model_id` 出现 `["modelscope","Qwen/Qwen3.8-27B"]`，CostReport `models` 列表出现两条语义不同的条目（`modelscope/Qwen...` 与 `provider/["..."]`）。
- 影响：成本/模型统计可读性与按模型聚合失真；不影响 Provider 实际计费（本地 fixture 0 成本）。

**E3-3（P2/P3）：夜间报告 Delivery 段 UNKNOWN 与持久状态不一致。**

- `writeReport` 调用 `continuation.costReport({projectId, planId})`，没有传 `delivery`（`night-dev-host.ts:267`）。
- `CostReportService` 的 `delivery` 完全来自调用方（`cost-report.ts:127`），markdown 直接打印 `UNKNOWN`（`:135`）。
- 实际 DB：Integration/M1/M2/INTEGRATION 均 ACCEPTED，Project `READY_FOR_HUMAN_ACCEPTANCE`；`night-report.json` 顶层也有正确的 `integration/formal`。
- 影响：运维报告误导；不是数据库/验收状态缺陷。**这是组装缺陷，不应靠改文案掩盖，应由 CostReport 从持久 Receipt/Milestone/Project 状态推导 delivery facts。**

**E3-4（P3）：CostReport 把真实免费 Provider 运行描述为 “Controlled Fake model”。**

- markdown 固定写 `## Cost (SIMULATED CONTROLLED FAKE)` 与 “All costs are simulated from the Controlled Fake model...”（`cost-report.ts:136`、`:148`）。
- 4F 的 Builder 是真实 ModelScope Qwen（免费额度），只有 PM/Reviewer 是本地 fixture；措辞不准确。它不是“把估算费用标为 SETTLED”的问题（价格 0 且 usage 来源是 PROVIDER_RESPONSE），但应在报告中区分 `FREE_TIER_NO_METERED_PRICE` 与本地 fixture。

**E3-5（P2，长期运行）：`checkCaps` 每个请求全量扫描历史 Evidence。**

- 即使 `budgetPolicy = MONITOR_ONLY`，代码也先读取全部 `PROVIDER_EGRESS_REQUEST`、对每条 `evidence.inspect`（读 blob/校验 hash），再在 L420 返回 allowed（`egress-gateway.ts:409-420`）。
- 当前 28 条请求无感；长期数千/数万条时会变成 O(n²) I/O，直接拖慢每个模型请求。
- 这是真实效率风险，不是“Token 节省”建议；MONITOR_ONLY 应在扫描前短路，LIMIT_ENFORCED 应使用持久计数器。

---

## F. Task / Milestone / Project Acceptance 可信性

### F1. 已核实的可信部分

- **Task Gate 不采信模型自报**：`AGENT_SELF_REPORT` 被排除出 `trusted`（`gate.ts:41`）；要求 `AGENT_EXECUTION_LOG` 且 `quiescent=true`（`:42-51`）；要求每个 SUCCEEDED Operation 有匹配 provider/fingerprint 的 `MODEL_INVOCATION_RECORD`（`:52-62`）；要求 Artifact 证据（`:68-72`）；要求 TEST_REPORT `checkId` + `passed` + `snapshotDigest` 与当前快照一致（`:108-113`）；Reviewer 必须 PASS（`:117-118`）。
- **测试是真实进程**：`checks.ts:41-54` 用 pinned test 文件 hash 选中测试并真实运行 `node --test`；4F 的 `TEST_REPORT` blob 含真实 `exitCode:0`、测试输出、`snapshotDigest`。
- **Task 验收记录绑定快照**：DB `task_acceptances` 含 `snapshotDigest`、`checks[].evidenceId`、`reviewerVerdict`、`artifactEvidenceIds`。
- **Git 集成验证真实 Git 身份**：合并前要求 Task COMPLETED+ACCEPTED、predecessor 已合并、Worktree result 存在、integration worktree clean；merge 后记录 commit/tree；`verifyAcceptance` 重新校验 head/tree/file SHA-256（`git-integration.ts:197-228`、`:256-271`）。
- **Formal 不是空壳**：proof 校验 policy/coverage/snapshot/task heads，运行固定检查（integration-evidence、project-suite 等），再次观察 snapshot，绑定 manifest hash；`settle` 释放前要求 quiescent + snapshot 重新一致 + 独立 release guard（无活跃 Writer/Open Session/dirty worktree）（`fake-host-proof.ts:42-142`；`runtime-host.ts:186-207`）。
- **Project READY 不能缺 Milestone**：`FakeFormalAcceptance.commit` 在 PROJECT 级要求 1 条 INTEGRATION + 全部 Milestone 记录（`formal-fake.ts:134-140`）；DB 实测 3 个 Milestone 均 ACCEPTED。
- **模型不能直接改验收条件**：Plan 审批把 contract/coverage/policy hash 写入 snapshot requirements（`formal-fake.ts:41-50`）；测试文件由 hash 选中；apply_patch 只允许 Update 且必须在批准输出路径（`patch-admission.ts:141-170`）。

### F2. 生产信任缺口（不是“验收代码完全假的”）

**F2-1（P1）：独立 Reviewer 是本地确定性 fixture，且配置为 PASS。**

- 4F 夜间 Host 的 Reviewer 由 `startGatewayProvider` 返回，`reviewModeByTask` 控制 `REQUEST_CHANGES` / `PASS`（`tests/fixtures/phase4c1-model-servers.ts:247-273`）。
- `night-host.json` 中两个 Task 均为 `"pass"`（`reviewModeByTask`, L21-24）。
- DB 中 3 条 `REVIEW_REPORT` 均 `PASS`，但它们的 `provider_response_evidence_id` 指向这个本地 fixture 的 `ROLE_MODEL_RESPONSE`。
- 结论：**REVIEW_REPORT 是真实 HTTP + 真实 Evidence，但不是独立语义审查**。Task Gate 的 `reviewerRequired` 不能区分“真实 Reviewer”与“配置为 PASS 的 fixture”。

**F2-2（P1）：Formal Acceptance 是 TEST_ONLY proof host。**

- `FormalTrustScope` 没有 `PRODUCTION`（`formal-fake.ts:13`）；4F 使用 `FREE_PROVIDER_TEST`（`night-dev-host.ts:206`）。
- `command_receipts` 中 5 条 formal 记录（integration、M1、M2、INTEGRATION、project）全部 `trustScope=FREE_PROVIDER_TEST`；project 记录状态为 `READY_FOR_HUMAN_ACCEPTANCE`。
- 4F 夜间 Host 本身是 `tests/live/night-dev-host.ts`，不是生产入口；生产入口 `src/main.ts` 并没有等价的夜间自主 Host 组合。
- 结论：**验收机制在工程上是真的（真实 Git/测试/证据），但它的信任域是测试域**。不能把 4F 的 `READY_FOR_HUMAN_ACCEPTANCE` 解读为“生产验收已具备”。

**F2-3（P1）：人工批准没有身份认证。**

- `recordPlanProposalApproval` 的 actor 是字符串 `human:phase4f-owner`（`night-dev-setup.ts:100`）；`approveVersion` 用 `human:${approval.approvalId}`（`:155`）。
- 没有 OS 身份、签名、MFA 或票据校验；任何能运行 setup/CLI 的本地进程都能写入这个字符串。
- 这与 4F 文档的 `HUMAN_IDENTITY_AUTH_NOT_VERIFIED` 一致。生产必须把“谁能批准”绑定到可验证身份。

**F2-4（P2）：模型自批/自改的结构性依赖 OS 隔离。**

- 从工具层看，模型无法访问审批 CLI/DB（无 shell/web，apply_patch 只改批准源文件）；但这一结论依赖 OS 隔离。4F 的 Host 项目可读写使“模型不能 self-approve”缺少 OS 层证明；当前 Deny 是账户级补丁。

**F2-5（P2）：Proof 的 release 后不可变性是“同一 receipt + fence generation”，但 integration worktree 仍可被拥有 OS 权限的进程改动。**

- `settle` 后会重新观察 snapshot（`fake-host-proof.ts:117-126`），`currentEffectiveness` 可以检测 STALE；但夜间报告只读 `formalStatus`，不会主动重新计算 effectiveness。拥有 OS 写权限的进程在正式验收后修改 integration 文件，不会自动撤销 Project READY（只会让后续 effectiveness 查询变 STALE）。
- 目前依赖“没有 Writer/Open Session/dirty worktree”的 release guard；这是应用层协调，不是 OS 不可变存储。生产需要把正式验收产物放到不可变/只读位置，或在读取 READY 时强制重新计算 effectiveness。

---

## G. 长期运行与执行效率

| 维度 | 观察 | 判断 |
|---|---|---|
| Session 复用 | 每个 Attempt 一个 Session，continuation/repair 复用同一 key；`ensureBuilderSession` 明确 one Session per Attempt（`continuation.ts:488-498`） | 良好 |
| Planner 调用时机 | `APPROVED_PLAN_REUSE` 下每个 Task 只记录 `PLAN_REUSE_DIRECTIVE`，不调用 Planner；4F `planReuses=2 / planningPasses=0 / plannerInvocations=0` | 良好 |
| Task 颗粒度 | 4F 真实 Planner 输出 2 个 Task，每个有独立交付物，不按文件机械拆分 | 良好 |
| Context | `WORKTREE_RESUME_SNAPSHOT` 只带真实 diff（64KB 上限）和每文件 8KB 预览，不重放完整历史（`worktrees.ts:261-284`） | 良好 |
| max_tokens 续跑 | 仅对 LIMIT_STOP_REASONS 续跑；同 Attempt/Session/Generation；stall signature 限次（`continuation.ts:583-601`） | 良好 |
| No-Progress | stall 签名 + `maxStalledContinuations` + Attempt limit（`attemptsPerTask`）+ repair 上限 | 良好 |
| 大文件 Patch | update-only、2MB 上限、hunk 唯一性；失败不整文件重写（`patch-admission.ts:156-167`） | 良好 |
| Egress 资源 | live controller 在所有成功/失败/取消/断开路径清理；`close()` abort + closeAllConnections（`egress-gateway.ts:473/498/508/518/522`、`:247-257`） | 良好 |
| Egress 计数器 | MONITOR_ONLY 仍全量扫描历史 Evidence（E3-5） | **P2 长期瓶颈** |
| Evidence/DB 增长 | 15 分钟 335 条 Evidence；无保留/归档策略；WAL 文件随运行增长 | P3（可观测性/运维） |
| 多 DSH 进程 | 4F `maxConcurrentTasks=1`，3 个 Session，终态 0 OPEN；Job Object 兜底 | 良好（单 Host） |
| 无响应取消 | Egress 有 `firstResponseTimeoutMs`/`streamIdleTimeoutMs`/`totalTimeoutMs` + `cancelLive`；DSH `cancelTask` 超时返回 `CANCEL_UNKNOWN` 时不假定已停止；不存在无限同步等待，但 UNKNOWN 会保留 | 可接受（UNKNOWN 语义正确） |
| 句柄/进程泄漏 | 4F 终态 0 OPEN Session、0 live egress、0 unsettled；`close()` 关闭 server + live controllers；未做长时间句柄计数 | 未发现已证实泄漏；长期需监控 |
| Host 轮询 | `TaskContinuationWorker` 250ms wake + EventEngine 驱动；不是“每个微小步骤重新 Planner” | 可接受 |
| 全量回归频率 | 仅阶段收口执行一次；本审计未重复跑全量（只做定向压力） | 符合质量优先 |

**结论 G：** 单 Host、2 个 Task 的 15 分钟样本没有明显的 Agent 循环/资源泄漏。最值得优先修的是 E3-5（Egress 全量扫描）与 Evidence 增长可观测性；不建议用任意货币/Token/Turn 上限替代进展控制。

---

## H. 自动化测试有效性

### H1. 基线

- `.test-data/latest-tests.tap`：1164/1164 PASS，0 fail/skip/cancelled；113 个编译后的测试文件；默认并发 4。
- 默认 `npm test` 使用 Fake ACP/Fake Provider；真实 DSH 测试在 `tests/live`，通过 `npm run test:dsh-live` 单独 opt-in（`package.json` scripts）。付费 Provider 不在默认套件中，符合“不能因日常测试产生费用”。
- 测试覆盖了大量真实状态转换：UNKNOWN 保留、Fence、Quarantine、Gate 拒绝、Recovery、Integration、Formal、Migration 011 checksum。
- 端口均 `listen(0)`；临时目录隔离；Fake Clock 与真实时钟分离；未见全局共享可变单例（除测试文件进程内的 `process.env` 测试值）。

### H2. 已复现的不稳定测试（FLAKE）

本审计执行：
```
node --test --test-concurrency=3 \
  dist/tests/integration/egress-gateway.test.js \
  dist/tests/integration/model-gateway.test.js \
  dist/tests/integration/phase3b2a-continuation.test.js
```
- 第 1、2 轮：89/89 PASS。
- 第 3 轮：88 pass / 1 fail。
- 失败：`openai: missing retains unknown liability without resend`
  - `AssertionError: 0 !== 1` at `dist/tests/integration/model-gateway.test.js:126`
  - 即 `assert.equal(f.calls(), 1)`：上游 HTTP handler 一次都没被调用。
  - 同时 `b.spent=0`、`b.held=900`、`b.unknown=1`、Operation=`UNKNOWN` 均通过。
- 源码对应：`tests/integration/model-gateway.test.ts:47` 设置 `timeout: 1000`；`:54-57` 等待最多 200×5ms=1s 后断言；`:57` 断言 `f.calls()===1`。
- 根因判断：在 3 个测试进程并发、CPU 竞争时，1s 的请求超时可能在请求真正到达上游 handler 前触发；Gateway 正确地把“未确认发送/未确认结果”置为 UNKNOWN 且不重发，因此 `calls=0`。**这是测试对时序的假设错误，不是产品把 UNKNOWN 归零或重复计费。**
- 与 4F 的关系：4F 报告把该历史事件记为 `FLAKE_ROOT_CAUSE_UNCONFIRMED`；本次复现给出了具体触发条件（非超时模式的测试也用 1s timeout + 1s 等待，负载下不足）。`egress-gateway` 的偶发 502 本次 3 轮未复现（单独 5 轮 dual-reservation 也全过），仍保持 `FLAKE_ROOT_CAUSE_UNCONFIRMED`。

### H3. 测试有效性判断

- **优点**：不是“只测名字”；大量测试断言持久状态（Operation/Reservation/Ledger/Fence/Evidence/Git tree），并覆盖失败路径（UNKNOWN、冲突、越权、quarantine、恢复拒绝）。
- **缺口**：
  1. 默认套件没有“真实 DSH + 真实 Provider”的端到端；4F 的夜间证据在 `tests/live`/sandbox 中，不在 `npm test` 的 1164 项里。真实 DSH 的回归依赖人工 opt-in，容易漂移。
  2. Reviewer 的“独立性”没有测试能区分 fixture 与真实 Reviewer；`reviewModeByTask=pass` 可以产生 PASS 的 REVIEW_REPORT。
  3. 并发/时序测试仍有 1s 级别的硬等待（H2）。
  4. 缺少 Host 单例/双 Host 干扰的自动化测试（D2-1）。
  5. 缺少“4F 运行时 Host 项目 OS 可写”的回归检查（当前边界证明是外部探针，不是 Host 启动门禁）。

---

## I. 已复现缺陷

| ID | 级别 | 缺陷 | 证据 |
|---|---|---|---|
| I-1 | **P0（生产准入）** | 4F 受控运行期间沙箱账户可读写 Host 源码根目录 | `boundary-proof.json` `host_project_read/write=ALLOW`；`token-probe.json` `hostProjectWrite=ALLOW`；`__token-probe.txt` Owner=`CodexSandboxOffline`；`docs/PHASE_4F_REPORT.md:161/331` |
| I-2 | P2（测试可靠性） | `model-gateway` 在 3 文件并发压力下 1/3 轮失败；上游调用数为 0 | 本审计第 3 轮日志；`tests/integration/model-gateway.test.ts:47/54-57` |
| I-3 | P2（成本归属） | 28 条 Builder Egress Ledger 无 `roleId`，CostReport 记 `UNATTRIBUTED` | `night.db` 查询；`egress-gateway.ts:306-310`；`budget.ts:139`；`cost-report.ts:73-79` |
| I-4 | P2（数据质量） | 本地 PM/Reviewer 的 `modelId` 为 `["modelscope","Qwen/Qwen3.8-27B"]`，污染模型统计 | `night.db` Ledger；`night-dev-host.ts:196-197`；`night-dev-setup.ts:64` |
| I-5 | P2（运维报告） | Night Report Delivery 显示 UNKNOWN，但 DB 已 ACCEPTED/READY | `night-dev-host.ts:267`；`cost-report.ts:127/135`；`night-report.md`；DB Milestone 查询 |
| I-6 | P2（成本报告） | 报告把真实免费 Qwen 运行标为 “SIMULATED CONTROLLED FAKE” | `cost-report.ts:136/148`；4F `ModelScope` 真实请求 28 条 |
| I-7 | P1（信任边界） | Reviewer 是本地确定性 fixture，`reviewModeByTask=pass`；Formal 是 TEST_ONLY proof host | `tests/fixtures/phase4c1-model-servers.ts:247-273`；`night-host.json:21-24`；`formal-fake.ts:8-13`；`night-dev-host.ts:206` |
| I-8 | P1（身份） | Plan 人工批准是未认证的 `human:` 字符串 | `night-dev-setup.ts:100/155`；`HUMAN_IDENTITY_AUTH_NOT_VERIFIED` |
| I-9 | P2（长期效率） | MONITOR_ONLY 下每个 Egress 请求全量扫描历史 Evidence | `egress-gateway.ts:409-420` |

---

## J. 尚未复现但值得关注的风险

标记为 `POTENTIAL_RISK_NOT_REPRODUCED` 的项：

1. **J-1（P1）双 Host 并发干扰**：D2-1 的 `createSession CREATING → attempts.start(null) → block() 失败他人 Attempt` 路径。代码路径已确认，但未在独立副本中启动两个 Host 实测。
2. **J-2（P2）PAUSE 期间在途模型调用继续**：代码路径确认（D2-2），未做真实 Provider 的暂停实验（不应在审计中发起付费请求；4F 是免费 Provider，但本次不重跑）。
3. **J-3（P2）DSH 是否有未触发 permission prompt 的写入工具**：4F overlay 已禁用 shell/web/subagent，`tool-fs` 只开 applyPatch；但 DSH 内部工具注册表未在本审计中逐项枚举。若存在 auto-allow 的写工具，应用层 Patch 准入不会执行，只剩 OS ACL。
4. **J-4（P2）Free Provider overlay 的 TOCTOU**：`writeFreeProviderPatch` 生成 proof 后，DSH 启动时读取 patch 文件；Host 没有在每次 spawn 前重新 hash 校验（`free-provider.ts:105` 只 inspect 一次）。若 patch 在 proof 后被替换，proof 仍匹配旧 hash。
5. **J-5（P2）正式验收后 integration worktree 被外部修改**：`currentEffectiveness` 会变 STALE，但 Project READY 不会自动撤销；夜间报告只读 `formalStatus`（F2-5）。
6. **J-6（P2）SQLite 多进程写竞争**：WAL + busy_timeout=20s；两个 Host 同时写时可能 `SQLITE_BUSY` 或长时间等待；未做双 Host 压测。
7. **J-7（P3）Evidence/DB 无界增长**：没有 retention/archival；长期夜间运行可能拖慢 `checkCaps`（E3-5）和 Evidence 校验。
8. **J-8（P3）Host 源码无 Git 基线**：无法证明审计对象与 4F 报告版本一致。

---

## K. 当前生产准入判断

### 结论：**NOT_READY（生产准入）**

理由（按严重性）：

1. **OS 隔离不是生产边界（P0）。** 4F 的边界证明与 token-probe 在 Host 启动前明确记录 Host 源码根 `READ/WRITE = ALLOW`，且沙箱账户实际创建了 `__token-probe.txt`。当前 ACL 虽对 `CodexSandboxOffline` 增加了显式 Deny，但：
   - 该 Deny 是账户级，不是组级；`CodexSandboxUsers: Modify` 仍存在；
   - 当前根目录还有两个无法解析的 SID 的 `Allow Modify`；
   - 没有以运行时账户重新做有效权限探针；
   - 沙箱账户仍是 `__token-probe.txt` 的 Owner（Owner 对自有对象有隐式 WRITE_DAC）。
   因此不能宣称“当前 OS 边界已闭合”，更不能据此开启生产无人值守。
2. **验收信任是测试域（P1）。** Task Artifact/测试/Git 是真实的，但 Reviewer 是配置为 PASS 的本地 fixture，Formal 是 `FREE_PROVIDER_TEST` 的 TEST_ONLY proof host，人工批准是未认证字符串。这不足以支撑“生产正式验收”。
3. **没有 Host 单一所有权（P1）。** 夜间 harness 的 PID 锁不能覆盖通用 Host；双 Host 存在 D2-1 干扰路径，可能失败/关闭另一个 Host 正在执行的 Attempt。
4. **Pause 语义不完整（P2）。** 暂停只阻止新 Task，不中止在途 Provider 调用；状态显示 PAUSED 可能掩盖仍在进行的模型请求。
5. **成本/报告有可复现的可观测性缺陷（P2）。** Role 归属、模型标识、Delivery facts、SIMULATED 文案都有明确证据；不阻断执行，但会误导生产运营与计费审计。

### 允许与禁止的运行场景

**可以继续（CONDITIONAL，仅限受控沙箱）：**
- 单 Host、单 Project、单 Task 并发（或已证明互不冲突的并行）；
- 独立 Windows 账户 + Job Object + 已验证的 Deny 边界；
- 仅使用隔离副本仓库，不使用真实客户数据/真实主分支；
- 免费或本地 Provider；MONITOR_ONLY；
- 每轮运行前重新执行有效权限探针，并在 Host 启动时强制校验；
- 人工对每个 Task 的产出做最终复核；Formal 结果只作工程证据，不作生产验收。

**禁止：**
- 在真实生产仓库、用户 Home、任何含凭据的目录附近开启无人值守；
- 依赖应用层 `allowed_write_paths` 代替 OS 隔离；
- 使用本地 fixture Reviewer 的 PASS 作为“独立审查”；
- 把 `READY_FOR_HUMAN_ACCEPTANCE` 当作生产 ACCEPTED；
- 双 Host 同时运行同一 DB（除非先实现 Host lease 并验证）；
- 把 4F 的 15 分钟免费 Provider 样本当作长期 SLA 或真实账单证据。

### 从 CONDITIONAL 到 PRODUCTION_READY 的必要条件

必须全部满足（不是新增 Phase，而是最小闭环）：
1. OS 边界：移除 Host 源码树上的沙箱组 Allow/孤儿 SID；改为组级 Deny；清理 Owner；以运行时账户重新探针并让 Host 启动门禁校验（含 TTL）。
2. Host 单一所有权：durable host lease 或强制文件锁；非 owner 不得 pump、block、close Session。
3. 验收信任：至少一个生产级独立 Reviewer（非 fixture）或明确的 `REVIEWER_SIMULATED` 标记且禁止其参与自动 ACCEPTED；Formal scope 不得在缺少生产 verifier 时升级。
4. 人工身份：Plan 与 Project 最终批准必须有可验证身份（OS 登录令牌/签名/工单）。
5. Pause/Stop 语义：PAUSE 要么 abort live，要么明确 `DRAINING` 并在状态/报告中可见；不得在 PAUSED 后产生新的 MODEL_INVOCATION。
6. 成本/Role/Model 归属与报告：Ledger roleId、modelId、Delivery facts、价格来源准确；UNKNOWN 不被归零，免费额度不被说成真实账单。
7. 测试：H2 的并发 flake 修复；增加双 Host、OS 边界门禁、PAUSE 的自动化测试。

---

## L. 需要 Trae 修复的最小问题集合

按根因合并，不新增多个开发 Phase：

1. **P0 OS 边界闭合**：ACL 组级 Deny + 移除孤儿 SID + 清理 `__token-probe.txt` Owner + 以 `CodexSandboxOffline` 真实复测 + Host 启动门禁校验边界证明（不能只信配置 `isolation.confirmed`）。
2. **P1 Host 单一所有权**：durable host lease（SQLite 行 + owner + expiry + CAS）或统一文件锁；`block()`/`closeSession` 校验 attempt execution owner；增加双 Host 干扰测试。
3. **P1 验收信任与 Reviewer 独立性**：把 fixture Reviewer 从“自动 ACCEPTED”路径移除，或使 Gate 记录 `REVIEWER_SIMULATED` 并禁止其满足 `reviewerRequired`；Formal scope 保持 TEST_ONLY 直到有生产 verifier。
4. **P1 人工身份**：Plan/Project 批准绑定可验证身份，拒绝裸 `human:` 字符串。
5. **P2 成本与报告一致性**：Egress Operation 继承 `attempt.assignedRole` 写 `roleId`；修正 `defaultModel`/`provider_model_id` 的 JSON 数组字符串；CostReport 从持久 Milestone/Receipt 推导 delivery；按 `pricingSource`/`usage_source` 输出真实成本语义。
6. **P2 PAUSE 语义**：PAUSE 时 `cancelLive('PROJECT_PAUSED')` 或显式 DRAINING；状态与报告反映在途请求。
7. **P2 Egress 计数器**：MONITOR_ONLY 在扫描前短路；LIMIT_ENFORCED 使用持久计数（prompt/attempt/task/run），避免 O(n²) Evidence 扫描。
8. **P2 并发测试修复**：`model-gateway` 非超时模式不要用 1s timeout + 1s 等待；等待上游 handler 或使用更长 timeout，只对 `timeout` 模式保留短超时；断言终态并输出诊断。
9. **P3 Overlay freshness**：每次 DSH spawn 前重新 hash `freeProvider.patchPath` 并与 proof 比较。
10. **P3 可观测性**：Status/Report 暴露 Evidence/DB 大小、Fence 状态、UNKNOWN 列表；不新增第二套状态机。

> 细则（影响范围、根因、复现、最小修复、测试、验收、是否阻断）见 `PHASE_5A_FIX_PLAN.md`。

---

## 最终回答（六问）

1. **最严重的三个工程风险**：
   1. OS 隔离不是生产边界（4F 运行时 Host 源码根可读写；当前仅账户级 Deny + 组 Allow 残留）。
   2. 验收信任是测试域（Reviewer 是 PASS fixture，Formal 是 TEST_ONLY proof host，人工批准未认证）。
   3. 缺少 Host 单一所有权（双 Host 可干扰/失败他人 Attempt），且 PAUSE 不中止在途模型调用。

2. **Windows 隔离、Tool Permission、Egress 能否真正阻止未批准项目与凭据访问？**
   - 凭据：当前证据支持“基本可以”（Home/.ssh/secrets 被 Deny；DSH env 不透传 Provider Key；网关 loopback + 固定上游 + per-Attempt 凭证）。
   - 其他项目：`QuantWorkbench`/4D/4E 证据根被 Deny；但 Host 源码根在 4F 运行时可读写，当前账户级 Deny 未做真实复测，组 Allow 仍在。**不能给出“生产可阻止”的结论。**
   - 结论：应用层 Tool Permission/Patch Admission 是有效的第二道防线，但不能替代 OS；当前 OS 边界不足以无人值守生产。

3. **是否存在 Task/Attempt/Session/Operation/Fence/Project 状态不一致导致错误执行？**
   - 单 Host 顺序路径：未发现会导致错误执行的已证实缺陷；UNKNOWN/Recovery/Fence 逻辑总体 fail-closed。
   - 双 Host：存在 D2-1 的干扰路径（未实测，代码已确认）。
   - Pause：在途模型调用不停止（P2）。
   - 持久状态与报告：Delivery UNKNOWN 是报告组装缺陷，不是 DB 状态不一致。

4. **正式验收是否有足够独立可信证据？**
   - Task 层：Artifact/测试/Git/Evidence 是真实的；Task Gate 不采信模型自报。
   - Milestone/Project 层：Formal 机制真实运行，但 scope 是 `FREE_PROVIDER_TEST`，Reviewer 是本地 fixture，人工批准无身份认证。**不足以支撑生产级独立验收；足以支撑受控工程验收。**

5. **是否适合开始真实生产级长时间无人值守开发？**
   - **不适合。** 生产准入为 `NOT_READY`。只能在受控沙箱、隔离副本、单 Host、免费/本地 Provider、人工最终复核的条件下继续。

6. **从受控 PASS 到生产准入，最小必须修什么？**
   - OS 组级 Deny + 真实账户复测 + Host 启动门禁（P0）；
   - Host 单一所有权/lease + 非 owner 不得 block/close（P1）；
   - 生产级 Reviewer 或明确禁止 fixture Reviewer 触发自动 ACCEPTED（P1）；
   - 人工身份认证（P1）；
   - Role/Model/Delivery/Cost 报告一致性（P2）；
   - PAUSE 中止/标注在途请求（P2）；
   - 并发测试 flake 修复（P2）。
   具体见 `PHASE_5A_FIX_PLAN.md`。
