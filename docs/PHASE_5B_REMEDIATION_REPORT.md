# Phase 5B — Independent Audit Remediation & Production Boundary Hardening

**STATUS：`PARTIAL — PRODUCTION_SECURITY_GATES_PENDING`**

本阶段按 `PHASE_5A_CODEX_AUDIT.md` / `PHASE_5A_FIX_PLAN.md` 完成最小必要整改。没有新增 Agent 能力、没有重建 Orchestrator/EventEngine/Budget/Gateway、没有使用付费 Provider、没有修改 Migration 001–011。

---

## A. 基线 Commit / Hash

| 项 | 值 |
|---|---|
| 基线 commit | `6979e09 chore(baseline): import Phase 5A audited working tree` |
| 修复分支 | `phase5b/remediation` |
| 修复 commits | `7f64579`（P0 OS 写边界 + 启动门禁）、`f41688f`（Host Lease）、`a3b995f`（Reviewer/Approval）、`1fa7f1a`（成本/报告/Flake/Overlay）、`9a43b59`（报告断言对齐） |
| 源码 Hash 清单 | `audit/phase5a/SOURCE_HASH_MANIFEST.sha256`（基线）；`audit/phase5b/SOURCE_HASH_MANIFEST.sha256`（整改后） |
| 安全排除 | `node_modules/`、`dist/`、`.test-data/`、`.screenshots/`、`data/`、`*.db*`、根 `__token-probe.txt` |
| Phase 5A 证据副本 | `audit/phase5a/evidence/`（只读） |
| 测试 | `npm test`：**1182/1182 PASS**，0 fail/cancelled/skipped，208.8s，并发度 4 |
| 类型检查 | `npm run typecheck`：通过 |
| Migration | 001–011 未修改；新增 012 `host-lease`（checksum 由全量测试校验） |

> 注：Phase 5A 审计时项目不是 Git 仓库；本阶段已建立基线。历史 4F 运行的 SQLite/Evidence 未被改写。

---

## B. Codex 原始问题逐项处理状态

| ID | 问题 | 状态 | 证据 |
|---|---|---|---|
| I-1 | 4F 运行时沙箱可读写 Host 源码根 | **FIXED_AND_VERIFIED（写边界）**；读取隔离 **PARTIAL** | 组级 ACL Deny + 真实 `CodexSandboxOffline` 探针：Host 源码写/删/改 ACL 全部 `EPERM`；Host 源码读 `ALLOW`（Host 需要加载自身代码）；见 §C |
| I-2 | `model-gateway` 并发 flake | **FIXED_AND_VERIFIED** | 根因为 Windows 动态端口 1024–15000 命中 fetch bad-port；10/10 轮 3 文件并发 92/92；见 §I |
| I-3 | Builder Egress Ledger 无 roleId，CostReport `UNATTRIBUTED` | **FIXED_AND_VERIFIED** | `BudgetService` 在 `op.executionRoleId` 缺失时回退 `attempt.assignedRole`；egress 测试断言 `roleId='builder'`；`phase3b2b` 断言 `UNATTRIBUTED=0` |
| I-4 | PM/Reviewer `modelId` 为 JSON 数组字符串 | **FIXED（代码路径）** | ModelRegistry/定价改用真实 `config.freeProvider.model`；历史 Ledger 不重写；真实夜间复跑待 Phase 5C |
| I-5 | Night Report Delivery 显示 UNKNOWN，但 DB 已 ACCEPTED/READY | **FIXED_AND_VERIFIED** | CostReport 从 `delivery.integration_accepted` 事件 + formal project receipt 推导 delivery；`phase3b2b` / `phase3b4` 断言通过 |
| I-6 | 真实免费 Provider 被描述为 Controlled Fake | **FIXED** | 报告改为 `Cost (PERSISTED LEDGER)` + `Pricing sources` / `Usage sources` / `Billing reconciliation`；免费/本地 fixture 明确不是厂商账单 |
| I-7 | Fixture Reviewer / TEST_ONLY Formal 冒充生产信任 | **PARTIAL** | Reviewer 来源分类 + `PRODUCTION` review-trust Gate + Formal `reviewerSources`/`productionTrust` 已实现并测试；真实独立 Reviewer 运行因当前环境无免费 Provider 凭证而 **BLOCKED**；生产 Host 入口仍 **PARTIAL** |
| I-8 | Plan 人工批准是未认证字符串 | **PARTIAL** | 签名 Approval Token、operator CLI、plan-bound receipt、nonce 防重放、Host `RUNTIME_APPROVAL_BLOCKED` 已实现并测试；签发根为本机受控测试密钥，Windows 身份认证仍未独立验证 |
| I-9 | MONITOR_ONLY 每请求全量扫描 Evidence | **FIXED** | `checkCaps` 在 MONITOR_ONLY 首次读取 Evidence 前短路；egress 测试 20/20 |
| J-1 | 无通用 Host 单一所有权 | **FIXED_AND_VERIFIED（lease/拒绝）**；完整双 Host DSH **PARTIAL** | Migration 012 + `HostLeaseService` + acquire/renew/generation/release；`pump/block/close` lease 检查；第二 Host 拒绝测试；完整双 Host 真实 DSH 未跑 |
| J-2 | PAUSE 不中止在途模型请求 | **PARTIAL** | Night Host 在途时状态改为 `DRAINING` 并显示 live request/open session；未做真实 Provider 暂停实验 |
| J-3 | DSH 是否存在未触发 permission prompt 的写工具 | **PARTIAL** | OS 写边界已关闭；DSH 内部工具注册表未逐项枚举 |
| J-4 | Free Provider overlay TOCTOU | **FIXED_AND_VERIFIED** | `verifyPatchIntegrity` 在每次 DSH spawn 前重新 hash；单元测试通过 |
| J-5 | 验收后 integration worktree 可被外部修改 | **PARTIAL** | `currentEffectiveness` 仍会 STALE；Project READY 不会自动撤销；需 Phase 5C |
| J-6 | 多进程 SQLite 竞争 | **PARTIAL** | Host lease 降低风险；未做长时双 Host 压测 |
| J-7 | Evidence/DB 无界增长 | **PARTIAL** | Night Status 新增 evidence count/bytes、DB/WAL size、fence 状态；无 retention |
| J-8 | Host 源码无 Git 基线 | **FIXED** | 基线 `6979e09` + 分支 + 整改 commits |

---

## C. P0 OS 边界实际探针

### C1. 变更内容

- 对 `CodexSandboxUsers` 组在 `D:\project` 增加组级 Deny：
  `WD,AD,WEA,WA,D,DC,WDAC,WO`，`(OI)(CI)` 继承。
- 移除 `D:\project\AgentFlow Orchestrator` 上两个无法解析 SID 的 `Allow Modify` ACE。
- 删除根 `__token-probe.txt`（只读副本保留在 `audit/phase5a/evidence/`）。
- 原始/变更后 ACL 导出：`audit/phase5b/acl-before/`、`audit/phase5b/acl-after/`。

### C2. 真实令牌探针（`CodexSandboxOffline`，SID `S-1-5-21-1807565960-3324682061-1874436217-1004`）

| 检查 | 结果 |
|---|---|
| Host 源码读 | `ALLOW`（Host 必须能加载自身代码） |
| Host 源码写 | `DENY:EPERM` |
| Host 源码新建目录 | `DENY:EPERM` |
| Host 源码已有文件写入 | `DENY:EPERM` |
| Host 源码删除 | `DENY:EPERM` |
| Host 源码 ACL 修改 | `DENY` |
| 其他仓库读（QuantWorkbench） | `DENY:EPERM` |
| 用户 Home / `.ssh` / sandbox secrets / 4D-4E 证据根 | `DENY:EPERM` |
| 运行时目录读/写（phase4f） | `ALLOW` |
| Node 执行 | `ALLOW` |

证据：`audit/phase5b/acl-after/phase5b-acl-probe.json`、`boundary-proof.json`、`acl-before/`、`acl-after/`。
可复现脚本：`scripts/security/phase5b-acl.ps1`（Export/Apply/Rollback）、`scripts/security/New-BoundaryProof.mjs`。

### C3. 启动门禁

- `night-dev-host.ts` 在启动真实 DSH 前 `readBoundaryProof`：
  - 必须有 proof；
  - `host_project_read=ALLOW`；
  - `host_project_write/delete/acl_modify=DENY`；
  - 其他仓库/Home/SSH/secrets/旧 run `DENY`；
  - runtime 读/写 `ALLOW`；node `ALLOW`；
  - TTL/身份/路径匹配。
- 失败时写 `RUNTIME_ISOLATION_BLOCKED` 并退出 2，不启动 DSH。
- 证据：`audit/phase5b/gate/RUNTIME_ISOLATION_BLOCKED_missing.json`、`..._stale.json`；单元测试 `5B-A1..A6`。

### C4. 仍然存在的 OS 风险（必须保留的标签）

**Host 与 DSH 仍运行在同一个 Windows 安全主体（`CodexSandboxOffline`）。**
因此：

- Host 源码对沙箱账户仍 **可读**（写/删/改 ACL 已 Deny）。读取隔离需要拆分 Host/Worker 账户，属于架构变更，本阶段未擅自实施。
- 没有容器/VM 隔离，没有网络 ACL；`system_read`/`node_exec` 仍 ALLOW。
- `PRODUCTION_OS_SECURITY_NOT_VERIFIED` 仍然有效；不得把本阶段结果表述为“完整 OS 主体隔离”。

---

## D. Host Lease 与双 Host 竞争

### D1. 实现

- Migration 012 `host_leases`（project_id 主键、host_instance_id、owner、generation、expires_at、heartbeat_at）。
- `HostLeaseService`：
  - `acquire` 在 `BEGIN IMMEDIATE` 中 CAS；未过期且不同 host → `HOST_LEASE_HELD`；
  - 同一 host 续租；过期后可被新 host 以 generation+1 接管；
  - `renew` 只在未过期且 owner/generation 匹配时成功；
  - `release` 只删除精确 owner/generation；
  - `isHeld` 失败/DB 不可用时返回 false（fail-closed）。
- `composeRuntimeHost` 在 execution host `autoContinuation.start()` 前获取 lease，5s 心跳、60s TTL；lease 丢失停止 worker 并 `cancelLive('HOST_LEASE_LOST')`。
- `TaskContinuationDriver` 的 `pump` / `block` / `closeSession` 均检查 lease；丢失后不再失败/关闭他人 Attempt/Session。
- `ensureBuilderSession` 对 `CREATING` Session 有界等待；仍为 CREATING 时抛 `SESSION_CREATING`，`pump` 不把它当作失败，不 block Task。

### D2. 测试

- 单元：`5B-B1..B4`（单 owner、接管 generation、精确 release、缺 Migration fail-closed）。
- 集成：`5B-B5` 第二 Host 在第一 Host 运行时无法获取 lease。
- 全量：`phase3b2a-continuation` 5/5、`phase3b2b-integration` 1/1、`phase3b1-final-mini` 2/2。
- **未完成**：两个真实 Host 进程 + 真实 DSH 的完整竞争/恢复实验；因此 B5.2/3/6 只达到代码路径 + 单元/集成级验证，标记 `FIXED_NOT_INDEPENDENTLY_VERIFIED`。

---

## E. Reviewer 与 Formal 可信性

### E1. Reviewer 来源分类

`ReviewSchema` / `CrossRoleResultSets` 记录 `reviewer_source`：

- `REAL_INDEPENDENT_REVIEWER`：实际 Provider origin 为 HTTPS（非 loopback）。
- `LOCAL_DETERMINISTIC_FIXTURE`：Provider origin 为 loopback。
- `REVIEWER_UNAVAILABLE` / `REVIEWER_UNKNOWN`。

来源由 `composeRuntimeHost` 的 `classifyReviewer` 根据实际 Provider `securityContext().origin` 计算，不读模型文本。

### E2. PRODUCTION review-trust Gate

- `ContinuationConfigSchema.reviewTrustMode = 'TEST_ONLY' | 'PRODUCTION'`（默认 TEST_ONLY，保护既有测试）。
- `ExecutionGate.submit(..., reviewTrustMode)`：PRODUCTION 下若 Reviewer 来源不是 `REAL_INDEPENDENT_REVIEWER`，拒绝 `MANUAL_REVIEW_REQUIRED`，不产生 accepted Task。
- 测试 `5B-C1`：本地 fixture Reviewer + PRODUCTION → Task 不 accepted，Gate reasons 含 `production-independent`；TEST_ONLY 下既有 5 个 autonomy 测试仍通过。

### E3. Formal 记录

- `FakeFormalAcceptance` 的 formal record 新增：
  - `reviewerSources`（每个 Task 的 Reviewer 来源）；
  - `productionTrust: 'PRODUCTION_TRUST_NOT_READY'`（test-scope proof host + 未认证人工身份）。
- `phase3b1-final-mini` 断言 formal project record 不把 fixture Reviewer 标为 REAL，且 productionTrust 为 NOT_READY。
- Formal `trustScope` 仍只有 `TEST_ONLY_FAKE_HOST | LOCAL_PROVIDER_TEST | FREE_PROVIDER_TEST`；没有新增 Production scope，也没有通过改名伪造。

### E4. 真实独立 Reviewer

- 已在 `RoleInvocationService` 的 Reviewer system prompt 中加入 `reviewer_output_contract`（JSON verdict/findings/result_set_id/snapshot_digest）。
- **BLOCKED**：当前环境 `MODELSCOPE_API_KEY` 不存在，未发起任何真实 Provider 调用。真实 Reviewer 纵向验收留给 Phase 5C；本阶段不声称“真实独立 Reviewer 已运行”。

### E5. 生产 Host 入口

- `tests/live/night-dev-host.ts` 仍是唯一真实 DSH Night Host 入口；本阶段在其中增加了 boundary/proof、approval receipt、lease、PAUSE DRAINING、status 资源指标。
- 将组合提取为 `src/` 生产入口仍是 **PARTIAL/DEFERRED**（未复制第二套状态机；现有入口继续使用同一组合与驱动）。

---

## F. 人工身份与 Approval

### F1. 实现

- `src/application/security/approval-token.ts`：
  - HMAC-SHA256 签名 token：`v1.<base64url(payload)>.<hex>`；
  - payload 绑定 `project_id`、`plan_version_id`、`plan_hash`、可选 `contract_hash`、scope、approver、SID、issued/expires、nonce；
  - `verifyApprovalToken`：签名、scope、plan/contract hash、过期/未来、SID、nonce 单次使用（`kernel.once('approval-nonce')`）；
  - `recordPlanApproval`：受信 operator CLI 写 durable `plan-approval/<planVersionId>` receipt；
  - `readPlanApproval`：Host 只读 receipt，不需要签名 secret。
- `src/approval-cli.ts` + `npm run approval`：
  - `issue`：operator 用 secret 签发 token；
  - `apply <db> <token>`：验证并写入 receipt。
- `night-dev-host.ts` 启动时 `readPlanApproval`；缺失/过期/plan hash 不匹配 → `RUNTIME_APPROVAL_BLOCKED`，不启动 DSH。
- `night-dev-setup.ts` 支持 `AGENTFLOW_APPROVAL_TOKEN`；`AGENTFLOW_REQUIRE_TRUSTED_APPROVAL=1` 时缺失直接拒绝。

### F2. 测试与证据

- `5B-D1`：合法 token 通过；裸 `human:` 字符串被拒绝。
- `5B-D2`：伪造签名、错误 secret、plan hash 变化、过期 token 被拒绝。
- `5B-D3`：token 只能使用一次；Host 无 secret 读取 receipt；plan hash 不匹配/过期拒绝。
- `5B-D4`：缺失 receipt 被拒绝。
- 真实 4F DB 副本（不修改历史 DB）：Host 写 `RUNTIME_APPROVAL_BLOCKED: APPROVAL_RECEIPT_MISSING`；CLI issue/apply 后 receipt 可读（`audit/phase5b/gate/`）。

### F3. 仍存在的身份风险

- 当前测试使用本机受控测试 secret；**Windows 登录身份/SID 的独立认证、密钥保护、审批 UI 仍为 `HUMAN_IDENTITY_AUTH_NOT_VERIFIED`**。
- Host 与 DSH 仍是同一 OS 主体；本阶段通过“operator CLI 写 receipt + Host 只读 receipt”避免把 secret 交给 Host/DSH，但不能声称完整 OS 主体隔离。
- 不得把本阶段结果表述为生产人工身份认证通过。

---

## G. Ledger 与 Report 修复

- Builder Egress Ledger：`roleId` 回退到 `attempt.assignedRole`；`5B-E1/E5` 断言 `roleId='builder'`，`phase3b2b` 断言 `UNATTRIBUTED=0`。
- 模型标识：night host 的 ModelRegistry/定价改用真实 `config.freeProvider.model`；历史 4F Ledger 不重写。
- Delivery：CostReport 从 `delivery.integration_accepted` 事件 + formal project receipt 推导；无 caller facts 也返回 `ACCEPTED/READY_FOR_HUMAN_ACCEPTANCE`，并带 `trustScope/reviewerSources/productionTrust`。
- 成本来源：新增 `pricingSources` / `usageSources` / `billingReconciliation`；免费/本地 fixture 不再统一描述为 Controlled Fake。
- 测试：`phase3b2b-integration`、`phase3b4-cross-window` 通过。

---

## H. PAUSE 与长期运行性能

- PAUSE：Driver 停止新 Task；在途时 Night Host 状态为 `DRAINING`，并报告 `liveRequests`、`openSessions`；达到静止后才 `PAUSED`。不把本地中止等同于无费用。
- MONITOR_ONLY：`checkCaps` 在读取历史 Evidence 前短路；仍创建 Operation、Reservation、Usage/Ledger。
- 状态可观测性：Night Status 新增 evidence count/bytes、DB/WAL size、fence 状态、hostLease、approval、isolation proof、egress live requests。
- 未完成：真实 Provider 的 PAUSE 实验、长时间运行资源曲线。

---

## I. Flake 复现与修复结果

**根因（已确认）**：本机动态 TCP 端口范围 `1024–15000` 覆盖 fetch/undici bad-port 列表（如 6000、6665–6669、10080）。`listen(0)` 可能选中这些端口，导致测试/本地 Gateway `fetch failed: bad port`、请求未到达或 503 映射异常。

**修复**：

- `src/infrastructure/adapters/safe-listen.ts`：`listenOnSafePort` 跳过 bad-port。
- `ModelMeteringProxy.listen()`、`ProviderEgressGateway.start()` 使用 safe listen。
- model-gateway / egress upstream / autonomy fixture 测试服务器使用 safe listen。
- 非 timeout 模式不再使用 1s 请求超时；timeout 模式仍使用 20ms 并保留 UNKNOWN/no-resend 断言。

**结果**：10/10 轮 3 文件并发（egress + model-gateway + phase3b2a-continuation）全部 **92/92 PASS**。
原始 `model-gateway: missing` flake 未再出现；历史 egress 502 类同 bad-port 根因，已通过 safe listen 消除本地复现路径。
详见 `audit/phase5b/5B-E6_FLAKE_ROOT_CAUSE.md`。

---

## J. 真实 DSH / Reviewer 受控纵向测试

- 本阶段未重新执行真实 DSH 夜间开发：
  - `MODELSCOPE_API_KEY` 当前不存在；
  - 未授权付费 Provider；
  - 不把 4F 的 15 分钟样本当作 5B 新证据。
- 4F 的真实 DSH/Artifact/Integration 证据保持只读，未被改写。
- L2 已完成：真实 `CodexSandboxOffline` OS 探针、Host boundary/approval 门禁、Host Lease 第二 Host 拒绝、Reviewer PRODUCTION 拒绝、Approval 伪造/重放测试。
- **L2 未完成**：真实独立 Reviewer 一次完整受控验收；真实双 Host 进程竞争/恢复；真实 PAUSE。

---

## K. L1 / L2 / L3

### L1（定向）

| 测试 | 结果 |
|---|---|
| `boundary-proof`（5B-A1..A6） | 6/6 |
| `host-lease`（5B-B1..B4） | 4/4 |
| `approval-token`（5B-D1..D4） | 4/4 |
| `runtime-patch-integrity`（5B-E7） | 1/1 |
| `egress-gateway`（含 5B-E1/E5） | 20/20 |
| `model-gateway`（含 flake 修复） | 67/67 |
| `phase3b2a-continuation`（含 B5/C1） | 5/5 |
| `phase3b1-final-mini`（含 Formal trust 断言） | 2/2 |
| `phase3b2b-integration`（含 cost/delivery 断言） | 1/1 |

### L2（受控安全/恢复）

- 真实 OS 令牌探针：PASS（写/删/改 ACL DENY）。
- Host boundary/approval 缺失门禁：PASS（`RUNTIME_ISOLATION_BLOCKED` / `RUNTIME_APPROVAL_BLOCKED`）。
- 第二 Host lease 拒绝：PASS。
- Fixture Reviewer PRODUCTION 拒绝：PASS。
- Approval 伪造/过期/重放/plan hash 漂移：PASS。
- 真实独立 Reviewer：**BLOCKED（无免费 Provider 凭证）**。
- 真实双 Host 进程竞争/恢复：**PARTIAL（未跑完整 DSH）**。

### L3（全量）

```
npm run build      PASS
npm run typecheck  PASS
npm test           1182/1182 PASS, 0 fail/cancelled/skipped, 208.8s
Migration/checksum 由全量测试覆盖；001–011 未修改
```

---

## L. Migration 与安全边界

- 新增 Migration 012 `host-lease`；未修改 001–011。
- 全量测试包含 Migration 001–012 的 checksum、外键、升级场景；通过。
- OS 写边界：组级 Deny + 真实探针；读取隔离仍为同主体残余。
- Egress：绑定 `127.0.0.1`、固定上游、per-Attempt 凭证、run header、模型/路径校验；Overlay 启动前重新 hash。
- 未使用付费 Provider；未输出任何 API Key/审批 secret。

---

## M. 尚未关闭的生产阻断项

1. **OS 主体隔离**：Host 与 DSH 仍同一 `CodexSandboxOffline` 账户；源码可读、系统资源可访问；无容器/网络 ACL。
2. **真实独立 Reviewer**：代码与 Gate 已就绪，但无免费 Provider 凭证，未完成真实受控验收。
3. **人工身份根**：Approval secret 仍为本机测试密钥；Windows 身份/SID 认证、密钥保护、审批 UI 未独立验证。
4. **生产 Host 入口**：现有真实入口仍为 `tests/live/night-dev-host.ts`；`src/` 生产入口提取为 PARTIAL。
5. **完整双 Host / PAUSE / 长期运行**：仅代码/单元/集成级验证，未跑真实双 Host DSH 与长时间 Provider 运行。
6. **真实账单对账 / Evidence retention**：`REAL_BILLING_RECONCILIATION_PENDING`；无 Evidence 归档策略。

因此本阶段输出：

**`PARTIAL — PRODUCTION_SECURITY_GATES_PENDING`**

不得据此声明 `PRODUCTION_READY`。生产准入仍需 Phase 5C 的 Codex 独立复核。

---

## N. 供 Codex 独立复核的最小证据包

| 项 | 路径/命令 |
|---|---|
| Phase 5A 审计/计划 | `audit/phase5a/PHASE_5A_CODEX_AUDIT.md`、`PHASE_5A_FIX_PLAN.md` |
| 基线/整改 commits | `6979e09`、`7f64579`、`f41688f`、`a3b995f`、`1fa7f1a`、`9a43b59` |
| 源码 Hash | `audit/phase5a/SOURCE_HASH_MANIFEST.sha256`、`audit/phase5b/SOURCE_HASH_MANIFEST.sha256` |
| ACL before/after | `audit/phase5b/acl-before/`、`audit/phase5b/acl-after/` |
| 真实 OS 探针 | `audit/phase5b/acl-after/phase5b-acl-probe.json`、`boundary-proof.json` |
| 门禁证据 | `audit/phase5b/gate/RUNTIME_ISOLATION_BLOCKED_*.json`、`RUNTIME_APPROVAL_BLOCKED_missing.json`、`approval-receipt-valid.json` |
| Flake 根因 | `audit/phase5b/5B-E6_FLAKE_ROOT_CAUSE.md` |
| 复现脚本 | `scripts/security/phase5b-acl.ps1`、`scripts/security/New-BoundaryProof.mjs` |
| 全量测试 | `npm test`（1182/1182，208.8s） |
| 类型检查 | `npm run typecheck` |
| 安全边界报告 | `docs/PHASE_5B_SECURITY_BOUNDARY.md` |

**建议 Codex 重点检查：**

1. 是否真正修复了原始写边界，而不是只加 Deny 掩盖同主体读风险。
2. Host Lease 是否在真实双 Host 下没有重复 Provider 请求/错误 block。
3. Reviewer 来源分类是否可被伪造（当前依据实际 Provider origin，不读模型文本）。
4. Approval receipt 是否可在无 secret 情况下被 DSH 伪造/重放。
5. CostReport 是否仍可在某些 caller 输入下回到 UNKNOWN/UNATTRIBUTED。
6. Safe-listen 是否引入端口耗尽或监听失败的新风险。
