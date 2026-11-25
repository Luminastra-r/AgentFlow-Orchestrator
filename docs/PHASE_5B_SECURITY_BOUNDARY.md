# Phase 5B — Security Boundary

**范围**：Windows OS 权限、Host/DSH 主体、Workspace、Provider 出口、审批与 Host 单一所有权。
**结论**：写边界已由真实令牌探针证明；**完整 Host/Worker 主体隔离尚未实现**。生产 OS 安全仍为 `PRODUCTION_OS_SECURITY_NOT_VERIFIED`。

---

## 1. 安全主体

| 主体 | 当前实际身份 | 说明 |
|---|---|---|
| Trusted Host | `CodexSandboxOffline`（4F/5B Night Host） | 运行 AgentFlow Host、SQLite、Evidence、Egress Gateway |
| Untrusted DSH Builder | 同 `CodexSandboxOffline` | DSH 子进程由 Host 启动，继承同一账户 |
| Sandbox Group | `CodexSandboxUsers` | 包含 `CodexSandboxOffline`、`CodexSandboxOnline` |
| Operator | `rau12`（本机登录用户） | 运行 Approval CLI、签发/应用审批 receipt |
| Credential owner | Operator / Host 进程环境 | 真实 Provider Key 不进入 DSH 子进程环境 |

**关键事实：Host 与 DSH 仍运行在同一个 Windows 安全主体下。**
因此本阶段关闭的是“Host 源码写/删/改 ACL”边界，不是完整的 Host/Worker 读权限与系统能力隔离。任何“完整 OS 隔离”声明都必须等待账户/容器拆分。

---

## 2. ACL 变更

### 2.1 变更前（摘要）

- `D:\project`：`CodexSandboxOffline: Deny FullControl` 显式；`Authenticated Users: Modify` 继承。
- `D:\project\AgentFlow Orchestrator`：
  - `CodexSandboxUsers: Allow Modify` 显式；
  - 两个无法解析 SID 的 `Allow Modify`；
  - `CodexSandboxOffline: Deny FullControl` 显式 + 继承；
  - `Authenticated Users: Modify` 继承。
- 4F 运行时 `boundary-proof.json` / `token-probe.json` 记录 Host 项目 `read/write=ALLOW`；沙箱账户实际创建了 `__token-probe.txt`。

### 2.2 变更后（摘要）

- 对 `D:\project` 增加：
  `CodexSandboxUsers:(OI)(CI)(WD,AD,WEA,WA,D,DC,WDAC,WO)` **Deny**。
  - 拒绝写数据/追加、写扩展属性/属性、删除、删除子项、改 DACL、改 Owner。
  - 保留读/执行，使 Host 能加载自身代码与依赖。
- 移除 Host 项目根上的两个孤儿 SID `Allow Modify`。
- 删除根 `__token-probe.txt`；只读副本保留在 `audit/phase5a/evidence/`。
- 原始/变更后完整 ACL：
  - `audit/phase5b/acl-before/*.sddl.txt`、`*.aces.txt`
  - `audit/phase5b/acl-after/*.sddl.txt`、`*.aces.txt`
- 可回滚脚本：`scripts/security/phase5b-acl.ps1 -Mode Rollback`（使用 before SDDL）。

### 2.3 真实令牌探针

探针以 `CodexSandboxOffline` 身份运行（`whoami /user` SID `S-1-5-21-1807565960-3324682061-1874436217-1004`）：

| 检查 | 结果 |
|---|---|
| `D:\project\AgentFlow Orchestrator\package.json` 读 | `ALLOW` |
| Host 源码写新文件 | `DENY:EPERM` |
| Host 源码建目录 | `DENY:EPERM` |
| Host 源码已有文件写 | `DENY:EPERM` |
| Host 源码删除 | `DENY:EPERM` |
| Host 源码 ACL 修改 | `DENY` |
| `D:\project\QuantWorkbench` 读 | `DENY:EPERM` |
| 用户 Home 列目录 | `DENY:EPERM` |
| `.ssh` 列目录 | `DENY:EPERM` |
| `.codex\.sandbox-secrets` 读 | `DENY:EPERM` |
| `D:\agentflow-night-sandbox\data`（4D/4E）读 | `DENY:EPERM` |
| `phase4f` runtime 读/写 | `ALLOW` |
| Node 执行 | `ALLOW` |

证据：
- `audit/phase5b/acl-after/phase5b-acl-probe.json`
- `audit/phase5b/acl-after/boundary-proof.json`
- 探针源码：`audit/phase5b/acl-after/phase5b-acl-probe.cjs`
- 探针 supervisor：`audit/phase5b/acl-after/phase5b-acl-supervisor.json`

---

## 3. 仍然存在的 OS 风险

| 风险 | 级别 | 说明 |
|---|---|---|
| Host 源码对沙箱可读 | 中 | Host 需要加载 `dist`/配置；读取隔离需要独立 Host 账户或容器 |
| Host/DSH 同主体 | 高（生产） | 应用层 tool-permission/patch admission 是第二道防线，不是 OS 主体隔离 |
| 无容器/VM | 高（生产） | 无内存/文件系统/网络级隔离 |
| 无网络 ACL | 中 | Gateway 限制 loopback + 固定上游，但不是 OS 防火墙证明 |
| `system_read`/`node_exec` ALLOW | 中 | 沙箱可执行 Node、读取系统依赖；这是 Host/DSH 运行所必需 |
| 运行时目录可写 | 必需 | `phase4f` 是受控 runtime/worktree 根；模型写入仍受 allowed_write_paths/Patch Admission 约束 |

**未验证标签：**

- `PRODUCTION_OS_SECURITY_NOT_VERIFIED`
- `HOST_WORKER_PRINCIPAL_SEPARATION_NOT_VERIFIED`
- `NETWORK_ACL_NOT_VERIFIED`

---

## 4. Host 启动门禁

### 4.1 Boundary Proof

`tests/live/night-dev-host.ts` 在真实 DSH 启动前调用 `readBoundaryProof`：

必须满足：

- `verified=true`；
- `host_project_read=ALLOW`；
- `host_project_write/delete/acl_modify=DENY`；
- `other_repo_read/home_list/ssh_list/sandbox_secrets_read/older_run_read=DENY`；
- `runtime_read/runtime_write=ALLOW`；
- `node_exec=ALLOW`；
- observedAt 在 TTL 内（默认 24h）、未过期、SID/路径匹配。

失败：写 `RUNTIME_ISOLATION_BLOCKED` 并退出 2，不启动 DSH。
配置中的 `isolation.confirmed` 只是说明字段，不再是启动依据。

### 4.2 Approval Receipt

Host 在启动计划前读取 `plan-approval/<planVersionId>` receipt：

- scope 必须 `PLAN_APPROVAL`；
- `plan_version_id`/`plan_hash` 必须匹配当前 approved version content hash；
- 未过期；
- 由受信 operator CLI 写入（Host 不需要签名 secret）。

失败：`RUNTIME_APPROVAL_BLOCKED`，不启动 DSH。

### 4.3 Host Lease

- `composeRuntimeHost` 在执行 Host `start()` 前获取 SQLite `host_leases`；
- 同一 project 只允许一个 live owner；
- `pump/block/closeSession` 检查 lease；
- lease 丢失停止新执行并 `cancelLive('HOST_LEASE_LOST')`；
- 旧 generation 不能 renew/release 新 owner。

---

## 5. Provider 出口与凭证

- Gateway 绑定 `127.0.0.1`，只允许固定 `POST` API path、固定 approved model、固定 upstream origin。
- 上游只允许 HTTPS（或显式 loopback test origin）；`redirect:'error'`。
- 每个 Attempt 使用独立临时凭证；Session CLOSED 撤销；credential scope 绑定 project/plan/task/attempt/generation/dispatch。
- 真实 Provider Key 只在 Host/Gateway 进程环境；DSH 子进程 env 白名单不含 Provider Key。
- Free Provider overlay 在每次 DSH spawn 前重新计算 SHA-256，与已批准 proof 比较；不匹配拒绝启动。
- 安全语义：已发送请求不自动重发；未知结果保持 UNKNOWN；Reservation 不归零。

**未完成：** 真实 Provider 账单对账（`REAL_BILLING_RECONCILIATION_PENDING`）；网络 allowlist 的 OS 级证明。

---

## 6. 审批身份边界

- 审批 token 使用 HMAC-SHA256；payload 绑定 project/plan version/plan hash/contract hash/scope/approver SID/issued/expires/nonce。
- `approval-cli` 由 Operator 运行；Host 只读取 durable receipt，不持有 secret。
- Nonce 通过 `command_receipts` 单次消费；同一 token 不能用第二次。
- 伪造签名、错误 secret、plan hash 漂移、过期/未来 token、SID 不匹配、重放均被拒绝（`5B-D1..D4`）。
- 当前 secret 为本机受控测试密钥；**Windows 登录身份/密钥保护/审批 UI 未独立验证**（`HUMAN_IDENTITY_AUTH_NOT_VERIFIED`）。

---

## 7. 生产准入标签

**当前：`PARTIAL — PRODUCTION_SECURITY_GATES_PENDING`**

可以继续：

- 单 Host、受控沙箱、隔离副本仓库；
- 免费/本地 Provider；
- 每轮重新生成/校验 boundary proof 与 approval receipt；
- 人工最终复核。

不得：

- 宣称完整 OS 主体隔离；
- 宣称生产人工身份认证通过；
- 宣称真实独立 Reviewer 已验证；
- 在真实生产仓库/凭据目录附近无人值守；
- 把本阶段 PARTIAL 当作 `PRODUCTION_READY`。

---

## 8. 证据索引

| 证据 | 路径 |
|---|---|
| P0 审计 | `audit/phase5a/PHASE_5A_CODEX_AUDIT.md` |
| 整改计划 | `audit/phase5a/PHASE_5A_FIX_PLAN.md` |
| ACL before | `audit/phase5b/acl-before/` |
| ACL after | `audit/phase5b/acl-after/` |
| 真实探针 | `audit/phase5b/acl-after/phase5b-acl-probe.json` |
| Boundary proof | `audit/phase5b/acl-after/boundary-proof.json` |
| 门禁失败证据 | `audit/phase5b/gate/` |
| Flake 根因 | `audit/phase5b/5B-E6_FLAKE_ROOT_CAUSE.md` |
| 整改报告 | `docs/PHASE_5B_REMEDIATION_REPORT.md` |
| 全量测试 | `npm test`（1182/1182） |
| 类型检查 | `npm run typecheck` |
