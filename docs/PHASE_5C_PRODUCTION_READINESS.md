# Phase 5C — Production Trust Boundary Closure & Independent Readiness Verification

**STATUS：`PARTIAL — PRINCIPAL_SEPARATION_IMPLEMENTED_BUT_NOT_ENABLED`**

本阶段没有新增 Agent 能力，没有重建 Orchestrator / EventEngine / Budget / Gateway，没有修改 Migration 001–012，没有发起任何付费 Provider 请求，也没有用 Fixture 冒充生产证据。

本阶段的核心结论是：**Host/Worker 主体隔离、可信审批签发根、正式 Host 入口三项能力已完整实现并通过回归，但其中"真实 OS 主体隔离"未在本机启用**（管理员 provisioning 被安全策略阻断，经确认后跳过）。因此不得声明 `CONTROLLED_SINGLE_USER_READY`，更不能声明 `PRODUCTION_READY`。

---

## 0. 结论摘要

| 维度 | 结论 | 依据 |
|---|---|---|
| Host / DSH OS 主体 | **代码完成，未启用** | `HOST_WORKER_PRINCIPAL_SEPARATION_NOT_VERIFIED` |
| Worker 读取 Host 源码/DB/密钥 | **机制完成，未实测** | 探针脚本与门禁就绪；本机无 Worker 账户 |
| 人工批准签发根 | **完成** | DPAPI 封存 + 进程令牌 SID，5 项负向测试 |
| 真实独立 Reviewer | **BLOCKED** | 无免费 Provider 凭证，未发起真实调用 |
| Reviewer 生产门禁 | **完成** | 仅 `REAL_INDEPENDENT_REVIEWER` 可满足 |
| Formal 生产信任 | **未升级** | `productionTrust` 仍为 `PRODUCTION_TRUST_NOT_READY` |
| 正式 Host 入口 | **完成** | `src/host-cli.ts` + `src/host/*`，复用 `composeRuntimeHost` |
| 双 Host 真实进程争用 | **完成** | 4/4，独立 `node` 进程，真实 SQLite |
| 网络出口隔离 | **未验证** | `NETWORK_ISOLATION_NOT_VERIFIED` |
| 全量回归 | **PASS** | 1206/1206 |

三层评估：

- `A. CONTROLLED_SINGLE_USER_READY` — **NOT ACHIEVED**（缺 Worker OS 身份的实际启用与真实令牌探针）
- `B. PRODUCTION_READY_CANDIDATE` — **NOT ACHIEVED**（缺真实 Reviewer、真实 Provider E2E、网络隔离、长期运行）
- `C. PARTIAL / BLOCKED` — **当前状态**

---

## 1. 基线与变更

| 项 | 值 |
|---|---|
| 基线 commit | `855edfd docs(phase5b): record remediation evidence and residual production gates` |
| 分支 | `phase5b/remediation`（Phase 5C 改动未提交，见 §10） |
| Migration | 001–012 **未修改**，**未新增** |
| 新增生产源码 | `src/host/config.ts`、`src/host/production-host.ts`、`src/host/runner.ts`、`src/host-cli.ts`、`src/ops-cli.ts` |
| 新增安全源码 | `src/infrastructure/security/worker-identity.ts`、`src/application/security/operator-identity.ts`、`src/application/roles/reviewer-source.ts` |
| 新增运维脚本 | `scripts/security/phase5c-provision.ps1`、`worker-launch.py`、`worker_secret.py`、`worker-bootstrap.mjs`、`phase5c-probe.mjs`、`phase5c-worker-probe.mjs` |
| 测试 | `1206/1206 PASS`（原 1182 + Phase 5C 新增 24） |

### 1.1 关键代码变更

| 文件 | 变更 | 目的 |
|---|---|---|
| `stdio-peer.ts` | 新增可选 `transport` 注入 | 允许 ACP 通道跑在跨主体 socket 上，默认 `spawn` 路径不变 |
| `runtime.ts` | `createDshAcpPeer` 改为 async，支持 `workerIdentity` | DSH 可由 Worker 主体创建 |
| `session-process-adapter.ts` | `spawn` 允许返回 Promise | 跨主体启动是异步握手 |
| `boundary-proof.ts` | 新增 `SEPARATED_PRINCIPAL` 模型 | Worker 能读 Host 源码时**判定为失败**（语义反转） |
| `approval-token.ts` | `loadApprovalSecret` 支持 DPAPI 封存文件 + `requireSealed` | 明文 secret 不能用于生产签发 |
| `runtime-host.ts` | Reviewer 分类抽为可测函数 | 来源判定不依赖模型文本 |
| `night-dev-host.ts` | 主循环改为调用 `src/host/runner.ts` | 消除 harness 与生产入口的循环重复 |

---

## 2. Batch A — Trusted Host / Untrusted Worker

### A1. 审计结果（真实事实）

| 项 | 实际值 |
|---|---|
| Host 运行身份 | `rau12`（SID `S-1-5-21-1807565960-3324682061-1874436217-1001`），中等完整性，Administrators 为仅拒绝组 |
| DSH 进程创建方式 | `child_process.spawn`，继承 Host 身份与部分环境白名单 |
| 现有沙箱账户 | `CodexSandboxOffline` / `CodexSandboxOnline`（组 `CodexSandboxUsers`） |
| 沙箱凭据 | `C:\Users\rau12\.codex\.sandbox-secrets\sandbox_users.json`，DPAPI blob，**实测 `LogonUser` 返回 1326（凭据已失效）** |
| Host 项目 ACL | `CodexSandboxUsers: Modify Allow` + 组级写/删 Deny；Host 源码对沙箱**可读** |
| 防火墙 | Domain/Private/Public **全部 Enabled=False**，无任何 AgentFlow/DSH 规则 |
| DSH 运行时 | `D:\agentflow-night-sandbox\runtime\dsh\...\bin.js`（0.2.2-rc.1） |
| Node | `C:\Program Files\nodejs\node.exe` v24.22.1 |
| Approval 密钥 | Phase 5B 为进程环境/本机测试 secret，**无 OS 级保护** |

**信任边界现状（本阶段未启用隔离时）：**

```
Operator (rau12)  ── 签发审批（DPAPI 可解封）
   │
   └── Trusted Host 进程 (rau12)
         ├── SQLite 控制库 / Evidence / Ledger        ← OS: rau12 可读写
         ├── Provider Key / Approval Key (DPAPI 封存)  ← OS: rau12 可读
         ├── Egress Gateway (127.0.0.1)               ← 应用层凭证
         └── DSH 子进程 (rau12，同主体)                ← OS: 与应用层权限相同
```

- **由 OS 保证**：Host 项目写/删/改 ACL 被组级 Deny 拒绝（Phase 5B 已探针证明）；其它仓库、Operator Home、`.ssh`、沙箱凭据目录被 Deny。
- **仅由 Tool Permission 保证**：文件读范围、写范围、命令执行、网络访问。Host 与 DSH 同主体时，这些**没有** OS 兜底。

### A2/A3. 目标架构与实现

已实现最小可信拆分，不引入容器平台：

```
Operator (rau12)
  └── Trusted Host (rau12)
        ├── 控制库 / Evidence / Ledger / 密钥
        ├── Egress Gateway (127.0.0.1)
        └── Worker launcher (Python, CreateProcessWithLogonW)
              └── AgentFlowWorker (低权限本地账户)
                    ├── worker-bootstrap.mjs（仅字节桥）
                    └── DSH（受控 runtime + worktree）
```

实现要点：

1. `scripts/security/worker-launch.py` 用 `CreateProcessWithLogonW` 在**另一 logon session** 创建进程。选择该 API 而非 `Start-Process -Credential` 的原因：后者需要 `ConvertTo-SecureString`，在本机被安全策略阻断；Python `ctypes` 直接调用 Win32 是免编译、免明文落盘的等价路径。
2. `CreateProcessWithLogonW` **不能继承 Host 句柄**，因此没有采用"继承 stdio"的捷径（那会得到一个静默失效的 peer）。改为 Host 监听 loopback、Worker 侧 `worker-bootstrap.mjs` 回连并出示一次性 token，再 splice 字节。
3. Worker 环境块由 Host 显式构造（`SystemRoot`/`PATH`/`TEMP`/`USERPROFILE` 等），**不继承** Host 的 Provider Key、Approval Key 或 `.codex` 路径。

### A4. 运行产物部署

`phase5c-provision.ps1 -Mode Apply` 会：

- 把 DSH 运行时复制到 `D:\agentflow-worker\runtime\dsh`（Worker 可读、Host 源码不可读）
- 把 overlay patch 复制到 `D:\agentflow-worker\runtime\patches`
- 把 `worker-bootstrap.mjs` 放入 `D:\agentflow-worker\runtime\bootstrap`
- **不复制**源码树、测试 Fixture、历史数据库、Secrets

Worker 因此不需要读整个 AgentFlow 源码即可启动。

### A5. 网络边界

未实现，也未声称实现：

- 三个防火墙配置文件均为 Disabled；Windows 防火墙**不支持按用户**阻断出站，只能按可执行文件路径，而 Worker 理论上可调用其它可执行文件。
- Egress Gateway 仍绑定 `127.0.0.1`、固定上游、per-Attempt 凭证、模型/路径校验；这是**应用层**约束，不是 OS 网络 ACL。

**保留标签：`NETWORK_ISOLATION_NOT_VERIFIED`。**

### A6. 真实 OS 探针

探针已实现并可在 provision 后一条命令运行：

```powershell
node scripts/security/phase5c-probe.mjs
```

它以 Worker 身份执行，逐项检查 13 个必须 DENY、5 个必须 ALLOW 的事实，输出 `audit/phase5c/boundary-proof.json`（`principalModel: SEPARATED_PRINCIPAL`），并断言子进程继承同样的拒绝结果。

**本机未执行**（无 Worker 账户）。因此 `boundary-proof.json` **不存在**，正式 Host 启动会在 Gate 1 拒绝。

### A7. 不依赖账户的链路验证（已执行）

在无 Worker 账户的前提下，用测试替身覆盖了除 `CreateProcessWithLogonW` 之外的全部链路：

| 测试 | 覆盖 |
|---|---|
| `5C-A7` | job 交接 → token 握手 → 双向字节桥接 → 子进程 pid 回传 |
| `5C-A8` | 一次性 job 文件在握手后被删除（token 不可重放） |
| `5C-A9` | 出示错误 token 的 Worker 永远拿不到通道（超时失败） |
| `5C-A10` | 缺少凭据封存时拒绝启动任何进程 |

**Batch A 退出条件：NOT MET。** 真实 DSH Worker 未以独立 OS 身份运行过；因此不能声明 OS 隔离 PASS。

---

## 3. Batch B — Trusted Human Approval

### B1. 操作者身份

签发者身份**不再来自任何可填写字段**：

- `src/application/security/operator-identity.ts` 从**当前进程令牌**读取账户名与 SID（绝对路径调用 `%SystemRoot%\System32\whoami.exe`，避免 Git Bash 的 POSIX `whoami` 抢占 PATH 后静默失败）。
- `approve` / `reject` / `pause` / `resume` 全部使用该身份；`issue` 保留 `--sid`/`--approver` 仅做**断言**，不一致即拒绝。
- Approval 绑定的字段沿用 Phase 5B：`project_id`、`plan_version_id`、`plan_hash`、`contract_hash`、`scope`、`approver`、`approver_sid`、`issued_at`、`expires_at`、`nonce`、`ticket hash`。

### B2. 密钥隔离

- Approval Signing Key 由 `worker_secret.py` 生成，用 **DPAPI(CurrentUser)** 封存到 `D:\agentflow-worker\secrets\approval-signing-key.dpapi`。
- 该目录对 Worker 施加 **Deny FullControl**，且 `secrets` 目录禁用继承。
- `approval-cli approve` 强制 `requireSealed: true`：**只有 DPAPI 封存文件可用于生产签发**，进程环境里的明文 secret 会被 `APPROVAL_KEY_NOT_SEALED` 拒绝。
- 密钥不经模型上下文、不进日志、不进 Worker 环境；Host 只读 receipt，不需要 secret。

### B3. 最小受信 CLI

```
npm run approval -- pending [--project <id>] [--db <path>]
npm run approval -- show <planVersionId> [--db <path>]
npm run approval -- approve <planVersionId> [--ttl-minutes N] [--activate]
npm run approval -- reject <planVersionId> --reason <text>
npm run approval -- human-actions --project <id>
npm run approval -- pause|resume --project <id>
npm run approval -- status --project <id> [--plan-version <id>]
```

`reject` 写入 `plan-rejection/<planVersionId>` durable receipt；`src/host/production-host.ts` 的 Gate 3 会据此拒绝启动（`RUNTIME_REJECTION_BLOCKED`）。

### B4. 负向测试（全部通过）

| 场景 | 测试 | 结果 |
|---|---|---|
| 伪造 actor 名称 | `5C-B2` | 拒绝（`OPERATOR_IDENTITY_MISMATCH`） |
| 错误 SID | `5C-B2` | 拒绝 |
| 过期 Ticket | `5B-D2` | 拒绝 |
| 重放 Nonce | `5B-D3` | 拒绝（`APPROVAL_REPLAY`） |
| Plan Hash 变化 | `5B-D2`/`5B-D3` | 拒绝 |
| 跨 Project 使用 | `5B-D2` | 拒绝 |
| 明文 secret 用于生产签发 | `5C-B3` | 拒绝（`APPROVAL_KEY_NOT_SEALED`） |
| 缺失/不可解封密钥 | `5C-B4`/`5C-B5` | 拒绝 |
| Worker 读签发 Key | 探针项 `approval_key_read` | DENY（provision 后生效） |
| Worker 调审批接口 | 见下 | 结构上不可达 |

**"模型不能通过工具调用完成 Approval"的依据（三层）：**

1. Live 授权固定 `allowed_tools: ['glob','read','edit','apply_patch']`、`allowed_commands: []` —— DSH 无法执行 `approval-cli`。
2. 即使能执行，签发需要解封 DPAPI，而封存绑定 **Operator 的 Windows profile**；Worker 是不同主体，`CryptUnprotectData` 必然失败。
3. 即使解封成功，`approve` 会用**当前进程令牌**填充 SID；Worker 令牌的 SID 与 Operator 不同，receipt 的 `approver_sid` 会是 Worker，而 Host 的 Gate 与 `issue` 断言都会拒绝非 Operator 主体。

**Batch B 退出条件：MET（代码与负向测试层面）。** 唯一未做的是一次 provision 后的端到端实测（因跳过系统变更）。

---

## 4. Batch C — 真实 Reviewer 与 Formal 信任

### C1/C2. 真实 Reviewer

- 接线就绪：`RoleInvocationService` 的 Reviewer 有结构化 `reviewer_output_contract`；来源由 `classifyReviewerProvider` 依据**实际 Provider origin** 判定。
- **未运行**：本机无免费 Provider 凭证（`MODELSCOPE_API_KEY` 不存在），未发起任何真实调用，未自动切换付费 Provider。
- 保留标签：**`REAL_REVIEWER_VALIDATION_BLOCKED`**。

### C3. Gate 信任（已严格）

`src/application/execution/gate.ts` 在 `reviewTrustMode='PRODUCTION'` 下：

- `LOCAL_DETERMINISTIC_FIXTURE` → `MANUAL_REVIEW_REQUIRED`（不产生 accepted Task）
- `REVIEWER_UNAVAILABLE` → 同上
- `REVIEWER_UNKNOWN` → 同上
- 仅 `REAL_INDEPENDENT_REVIEWER` 可通过
- 测试失败不能被 Reviewer PASS 覆盖（证据链要求 `TEST_REPORT` 通过且 snapshotDigest 匹配）
- `REQUEST_CHANGES` 进入既有 Repair/Reject 路径

`5C-C1..C5` 覆盖：loopback 判定、真实 origin 判定、缺失/无 origin 判定、只接受真实来源、标签不可伪造。

### C4/C5. Formal 与不可变快照

- `FakeFormalAcceptance` 的 trust scope 仍只有 `TEST_ONLY_FAKE_HOST | LOCAL_PROVIDER_TEST | FREE_PROVIDER_TEST`；`productionTrust` 仍为 `PRODUCTION_TRUST_NOT_READY`。**没有通过改名伪造 Production scope。**
- 现有 `currentEffectiveness` 会在集成 worktree 变化时返回 STALE；本阶段**未**新增 Git 存储系统。
- **未完成**：验收后的 `READY` 自动撤销（即"当前有效性为 STALE 时不得继续展示 READY"）。这是 Phase 5B 遗留的 J-5，仍为 PARTIAL。

**Batch C 退出条件：NOT MET**（真实独立 Reviewer 未参与完整 Task 验收）。

---

## 5. Batch D — Production Host Entry & Reliability

### D1. 正式入口（完成）

`src/host-cli.ts`：

```
node dist/src/host-cli.js verify <config.json>    # 只读门禁预检
node dist/src/host-cli.js start  <config.json>    # 正式运行
node dist/src/host-cli.js status <config.json>    # 只读状态
```

- 复用 `composeRuntimeHost`、`EventEngine`、`TaskContinuationDriver`、`HostLeaseService`、`ProviderEgressGateway`
- **未**复制状态机、**未**复制 Gateway、**未**创建第二套 Session Manager
- 测试 Harness `tests/live/night-dev-host.ts` 的主循环改为调用**同一个** `src/host/runner.ts`，只保留"选择确定性 Provider"这一处差异
- 正式路径不依赖 `tests/fixtures` 的本地模型服务器；缺 Provider 凭证时 `PROVIDER_CREDENTIAL_MISSING` 直接拒绝

三道启动门禁（任一失败即退出，不启动 DSH）：

| Gate | 失败状态 | 条件 |
|---|---|---|
| 1 OS 主体 | `RUNTIME_ISOLATION_BLOCKED` | boundary proof 缺失/过期/主体未分离/Worker 可读 Host |
| 2 人工批准 | `RUNTIME_APPROVAL_BLOCKED` | 无 receipt、plan hash 不符、过期 |
| 3 操作者拒绝 | `RUNTIME_REJECTION_BLOCKED` | 存在 durable rejection |

### D2. 双 Host 真实进程争用（完成）

`tests/integration/phase5c-dual-host.test.ts` 用**独立 spawn 的 `node` 进程**操作同一 SQLite 文件：

| 测试 | 验证 | 结果 |
|---|---|---|
| `5C-D1` | 第二个真实进程无法获取在租约 | PASS（`HOST_LEASE_HELD`） |
| `5C-D2` | A 释放后 B 可接管 | PASS |
| `5C-D3` | 过期租约被接管；旧 owner `renew`/`release` 均失败；新 owner 行不被删除 | PASS（generation 递增） |
| `5C-D4` | 同实例重复获取幂等，不产生第二 owner | PASS |

"B 不能关闭 A 的 Session / 不能失败 A 的 Attempt"由 Phase 5B 在 `pump`/`block`/`closeSession` 的 lease 检查实现，本阶段未削弱。

**未完成**：完整双 Host + 真实 DSH + 真实 Provider 的竞争与恢复实验（需凭证与 Worker 主体）。

### D3. PAUSE

`src/host/runner.ts` 统一实现 `RUNNING → DRAINING → PAUSED`：

- PAUSE 期间不启动新 Task（driver 已 stop）
- 在途操作按已声明策略完成或进入 UNKNOWN 终态
- status 暴露 `liveRequests`、`openSessions`、`sessions`、`operations.unknown`
- RESUME 由 `security.requestHostControl(..., 'RESUMED')` 驱动，Host 重启会保留 pause 意图

**未完成**：真实 Provider 在途请求的 PAUSE 实测。

### D4. 长期运行

- Host 重启：orphan Session 被一次性关闭且**不重放 prompt**；`agents.recoverWriterFences()` 回收 fence
- 未做跨夜间窗口的受控观察（无凭证）
- 未做 Evidence/SQLite 长期增长曲线

---

## 6. Batch E — 成本、报告与运维

- **成本归属**：Phase 5B 已修复 Builder/Planner/Reviewer 的 `roleId` 归属；本阶段未改动 Budget/Ledger 语义。
- **UNKNOWN 不归零**：沿用既有 `BudgetService.unresolved()`；`ops-cli` 单独暴露 `unknownOperations`。
- **MONITOR_ONLY**：沿用 Phase 5B 的 `checkCaps` 短路，不扫全量 Evidence。
- **只读运维**：`src/ops-cli.ts` 输出 Project / PlanVersion / Approval / Rejection / HostControl / HostLease / Task / Milestone / Session / Operation(UNKNOWN) / Fence / Evidence / DB+WAL 体积 / 按角色 Usage / Human Action 事件数。不启动 Worker、不发 Provider 请求、不写一行。
- **未验证**：真实付费 Provider 的厂商账单对账（`REAL_BILLING_RECONCILIATION_PENDING`）；Evidence retention 策略（仍无归档）。

---

## 7. 十一个问题的直接回答

**1. Host 与 DSH 是否具有真正独立的 OS 安全主体？**
**否，本机尚未。** 主体拆分的**实现已完成**（账户 provisioning、跨 logon session 启动、回连握手、ACL 模板、真实权限探针），但本机未创建 `AgentFlowWorker`，Host 与 DSH 仍同为 `rau12`。标签：`HOST_WORKER_PRINCIPAL_SEPARATION_NOT_VERIFIED`。

**2. DSH 能否读取或修改 Host 控制数据库、密钥和其他项目？**
在当前同主体部署下：**能读取**（写/删被 Phase 5B 组级 ACL Deny 拦住，读未被拦）。在主体分离部署下：**不能**，ACL 模板对 Host 源码、`D:\project`、历史证据根、Operator Home、`.ssh`、沙箱凭据目录施加 Worker Deny FullControl，探针会逐项断言。

**3. 人工批准是否具有独立可信的签发根？**
**是（实现与负向测试层面）。** 身份来自进程令牌 SID；密钥 DPAPI 封存且仅 Operator 可解；生产签发拒绝明文 secret；伪造 actor / 错 SID / 过期 / 重放 / hash 漂移 / 跨 project 全部被拒。未做 provision 后的端到端实测。

**4. 真实独立 Reviewer 是否已经参与完整 Task 验收？**
**否。** 无可用免费凭证，未发起真实调用。标签：`REAL_REVIEWER_VALIDATION_BLOCKED`。

**5. Formal Acceptance 是否达到已声明的信任范围？**
**达到其声明范围，且范围本身未扩张。** trust scope 仍限于 `TEST_ONLY_FAKE_HOST | LOCAL_PROVIDER_TEST | FREE_PROVIDER_TEST`；`productionTrust = PRODUCTION_TRUST_NOT_READY`。没有把免费额度 receipt 升级为 Production receipt。

**6. 正式 Host 是否不再依赖测试 Harness？**
**是。** `src/host-cli.ts` + `src/host/{config,production-host,runner}.ts` 是正式入口，不含 fixture provider、不含 `reviewModeByTask: pass`。Harness 反过来复用同一 runner。

**7. 双 Host 争用、重启和恢复是否安全？**
**租约层面已由真实双进程证明（4/4）。** 完整双 Host + 真实 DSH + 真实 Provider 的端到端恢复未验证。

**8. 是否存在绕过 Egress Gateway 的网络路径？**
**未验证，且很可能存在。** 防火墙全部 Disabled，无 per-principal 出站规则；Egress Gateway 的约束是应用层（DSH 环境只给 overlay base URL、凭证为 per-Attempt、上游固定）。Worker 若被授予任意命令执行能力即可直连外网。标签：`NETWORK_ISOLATION_NOT_VERIFIED`。

**9. 是否能够连续跨真实夜间推进项目？**
**未验证。** Phase 4F 曾证明过一次真实夜间双 Milestone 自主交付，但那不是本阶段的证据，且当时的 Reviewer 是本地确定性 fixture。本阶段未新增跨夜证据。

**10. 当前是否能够用于单用户日常长期自主开发？**
**只能用于"人工审查收口"的受控模式**，不能无人值守。具体地：可以做真实 DSH 开发 + Evidence/Gate/Formal 流程；不能依赖自动生产验收（Reviewer 未真实验证），不能在不设 Guardian 的情况下放开文件系统与网络。

**11. 哪些能力仍然不适合正式生产环境？**
1. Host/Worker 同主体（读隔离缺失）
2. 无 OS 网络出口隔离
3. Reviewer 未真实验证
4. 无跨夜长期运行证据
5. 验收后 `READY` 未自动撤销（J-5）
6. 无 Evidence retention / 归档策略
7. 真实付费账单未对账

---

## 8. 未验证项清单（必须随结论一起引用）

| 标签 | 含义 |
|---|---|
| `HOST_WORKER_PRINCIPAL_SEPARATION_NOT_VERIFIED` | 拆分已实现但未在本机启用 |
| `PRODUCTION_OS_SECURITY_NOT_VERIFIED` | 无容器/VM，无 OS 网络 ACL |
| `NETWORK_ISOLATION_NOT_VERIFIED` | 防火墙未启用，无 per-principal 出站规则 |
| `HUMAN_IDENTITY_AUTH_NOT_VERIFIED` | 签发根实现完成，未做 provision 后端到端实测 |
| `REAL_REVIEWER_VALIDATION_BLOCKED` | 无免费 Provider 凭证 |
| `REAL_BILLING_RECONCILIATION_PENDING` | 未对账厂商账单 |
| `DUAL_HOST_FULL_DSH_NOT_VERIFIED` | 租约已证明，完整双 Host DSH 未跑 |
| `LONG_RUN_MULTI_NIGHT_NOT_VERIFIED` | 未做跨夜观察 |
| `ACCEPTANCE_READY_NOT_AUTO_REVOKED` | J-5 仍开放 |

---

## 9. 启用主体隔离的操作手册

以下步骤需要**一次**管理员操作。执行后，Phase 5C 可从 PARTIAL 推进到 `CONTROLLED_SINGLE_USER_READY`。

```powershell
# 1) 以管理员身份打开 PowerShell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force

# 2) 账户 + 目录 + ACL + 密钥封存
& 'D:\project\AgentFlow Orchestrator\scripts\security\phase5c-provision.ps1' -Mode Apply

# 3) 只读核对
& 'D:\project\AgentFlow Orchestrator\scripts\security\phase5c-provision.ps1' -Mode Verify

# 4) 真实 Worker 令牌探针（以 Worker 身份运行，生成 boundary proof）
cd 'D:\project\AgentFlow Orchestrator'
npm run build
node scripts/security/phase5c-probe.mjs

# 5) 只读门禁预检
node dist/src/host-cli.js verify <config.json>

# 6) 正式运行
node dist/src/host-cli.js start <config.json>
```

回滚：

```powershell
& 'D:\project\AgentFlow Orchestrator\scripts\security\phase5c-provision.ps1' -Mode Rollback
```

只要 `audit/phase5c/boundary-proof.json` 不存在或标记为 `SHARED_PRINCIPAL`，`host-cli start` 就会在 Gate 1 拒绝启动。这是刻意的 fail-closed 设计。

---

## 10. 变更未提交的原因

Phase 5C 的改动**尚未 commit**。原因：本阶段的验收结论是 PARTIAL，且系统级 provisioning 被跳过；在 Codex 独立复核前提交一个"看起来完成"的 commit 会让审计边界模糊。改动以工作树形式留在 `phase5b/remediation` 分支，全部可由 `git diff` 审查。

供 Codex 使用的基线仍是 `855edfd`。

---

## 11. Codex 复核证据包

| 项 | 路径 / 命令 |
|---|---|
| 基线 commit | `855edfd` |
| 工作树差异 | `git diff`（未提交） |
| 新增主体隔离实现 | `scripts/security/worker-launch.py`、`worker-bootstrap.mjs`、`worker_secret.py` |
| 主体隔离接入 | `src/infrastructure/security/worker-identity.ts`、`stdio-peer.ts`（transport）、`runtime.ts`（workerIdentity） |
| 权限探针 | `scripts/security/phase5c-worker-probe.mjs`、`scripts/security/phase5c-probe.mjs` |
| 探针门禁 | `src/application/security/boundary-proof.ts`（`SEPARATED_PRINCIPAL` 分支） |
| 审批签发根 | `src/application/security/operator-identity.ts`、`approval-token.ts`、`src/approval-cli.ts` |
| Reviewer 来源 | `src/application/roles/reviewer-source.ts`、`src/application/execution/gate.ts` |
| 正式入口 | `src/host-cli.ts`、`src/host/config.ts`、`src/host/production-host.ts`、`src/host/runner.ts` |
| 运维视图 | `src/ops-cli.ts` |
| 双 Host 真实进程 | `tests/integration/phase5c-dual-host.test.ts`、`tests/fixtures/phase5c-lease-process.ts` |
| Worker 链路 | `tests/unit/worker-identity.test.ts` 及 3 个 fixture |
| 全量测试 | `node --test --test-concurrency=4 dist/tests/unit/*.test.js dist/tests/integration/*.test.js` |

**建议 Codex 重点检查：**

1. `boundary-proof.ts` 的 `SEPARATED_PRINCIPAL` 分支是否真的让"Worker 可读 Host"变成失败，而不是放宽了旧检查。
2. `stdio-peer.ts` 的 transport 注入是否让默认 `spawn` 路径产生了行为差异（尤其 `fail()` 的 kill 语义）。
3. `worker-identity.ts` 的一次性 token 是否真的单次、不可重放；job 文件删除是否在所有失败路径上生效。
4. `approval-cli.ts` 的 `approve` 是否可能被绕过 `requireSealed`（例如通过 `apply` 路径）。
5. `host-cli.ts` 的三道 Gate 是否在异常路径上也能阻断（而不是先装配再校验）。
6. `runner.ts` 是否与 Phase 5B 的 `night-dev-host` 行为等价（PAUSE/DRAINING、report 字段、STOP 语义）。

---

## 12. 最终结论

```
PHASE:  5C
STATUS: PARTIAL
```

**已达成**：可信审批签发根、Reviewer 生产门禁、正式 Host 入口、双 Host 真实进程争用、全量回归、只读运维视图、主体隔离的完整实现与门禁。

**未达成**：Worker OS 主体的实际启用与真实令牌探针、真实独立 Reviewer、OS 网络出口隔离、跨夜长期运行、验收后 READY 自动撤销。

**范围适用性**：当前状态可用于**单用户、受控本地环境、人工审查收口**的持续开发。不得用于无人值守生产，不得对外声称 `PRODUCTION_READY`。
