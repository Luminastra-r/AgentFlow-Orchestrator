# PHASE 5A — 问题整改计划（Codex 审计）

本计划只包含有实际证据或已定位代码路径的必要整改项。按根因合并，不新增 Phase、不重建 Orchestrator/Budget/EventEngine。
状态标记：
- `PROVEN`：有运行时/持久化/OS 证据。
- `CODE_PATH`：代码路径已确认，未做完整运行时复现（`POTENTIAL_RISK_NOT_REPRODUCED`）。
- `TEST_ONLY`：仅影响测试可靠性/报告，不影响生产数据。

---

## 1. P0 — OS 边界未闭合（Host 源码根在 4F 运行时可读写）

| 项 | 内容 |
|---|---|
| 优先级 | **P0**（阻断 Production Ready；受控沙箱可在重新探针后继续） |
| 影响功能 | 所有 DSH Builder/Reviewer 的 OS 隔离、Host 源码与数据机密性、无人值守可信性 |
| 代码/证据路径 | `D:\agentflow-night-sandbox\phase4f\data\boundary-proof.json`（`host_project_read/write=ALLOW`）；`token-probe.json`（`hostProjectWrite=ALLOW`）；`D:\project\AgentFlow Orchestrator\__token-probe.txt`（Owner=`CodexSandboxOffline`，创建 20:56:09）；`docs/PHASE_4F_REPORT.md:161/331`；ACL：`Get-Acl 'D:\project\AgentFlow Orchestrator'` |
| 问题根因 | `D:\project` 与 Host 源码根对 `Authenticated Users`/`CodexSandboxUsers` 有继承/显式 `Modify`；4F 运行时只有账户级（或没有）Deny。当前新增的 `CodexSandboxOffline: Deny FullControl` 是事后补丁，且组 Allow 与两个无法解析 SID 的 Allow Modify 仍在；没有以运行时账户重新验证有效权限。 |
| 可复现证据 | 1) 4F 边界探针在 Host 启动前（21:03:52）记录 Host 源码根读写 ALLOW；2) 沙箱账户实际创建了 Host 源码根下的 `__token-probe.txt`；3) 当前 ACL 仍有 `CodexSandboxUsers: Allow Modify` 与两个孤儿 SID Allow Modify。 |
| 最小修复建议 | 1) 从 `D:\project` 与 `D:\project\AgentFlow Orchestrator` 移除 `CodexSandboxUsers` 的 Allow Modify；2) 为沙箱用户**和组**添加显式 Deny（至少 `Modify`/`Write`/`AppendData`/`Delete`/`DeleteChild`），覆盖继承；3) 移除/隔离两个无法解析 SID 的 ACE；4) 将 `__token-probe.txt` 删除或把 Owner 改为 Host 用户（Owner 对自有对象有隐式 WRITE_DAC）；5) 用 `CodexSandboxOffline` 实际登录/`CreateProcessWithLogonW` 重跑 `token-probe.js`，记录 `whoami`、读/写/删除/改 ACL 结果；6) Host 启动时读取并校验带 TTL 的 boundary proof（不能只信 `night-host.json.isolation.confirmed`）；7) 失败则拒绝启动。 |
| 必要测试 | 新增/复用 OS 探针：Host 源码根、`D:\project\QuantWorkbench`、`C:\Users\<user>`、`.ssh`、`.codex\.sandbox-secrets`、4D/4E 证据根；断言读/写/删除/创建子目录/改 ACL 全部 `EPERM`。测试必须使用真实沙箱令牌，不能只检查 ACL 文本。 |
| 解决后的验收标准 | 以 `CodexSandboxOffline` 运行探针：Host 源码根、其他仓库、Home、`.ssh`、secrets、旧 run 根全部 `DENY:EPERM`；Host 启动门禁拒绝过期/缺失/不匹配的 boundary proof；ACL 中不存在沙箱组/孤儿 SID 的 Allow Write。 |
| 是否阻断 Production Ready | **是** |

---

## 2. P1 — 缺少 Host 单一所有权，双 Host 可干扰他人 Attempt

| 项 | 内容 |
|---|---|
| 优先级 | **P1**（阻断生产无人值守；单 Host 受控运行不受影响） |
| 影响功能 | 多 Host/多进程恢复、Task/Attempt/Session 状态一致性、执行安全 |
| 代码路径 | `src/application/runtime-host.ts`（无 Host lease）；`src/application/autonomy/continuation.ts:285-336`（pump）、`:488-497`（createSession 后直接用 `externalSessionId`）、`:326-329` 与 `:937-950`（block）；`src/application/agents/orchestrator.ts:178-201`（createSession 幂等返回 CREATING 行） |
| 问题根因 | 夜间 harness 的 PID 文件锁（`tests/live/night-dev-host.ts:72-93`）只保护该 harness；通用 `composeRuntimeHost` 没有 durable 单 Host lease。两个 Host 可同时 `pump()`；当 Host B 拿到 Host A 尚未 OPEN 的 Session 行时，`attempts.start` 会因 `externalSessionId=null` 抛错，`pump()` 随即 `block()`，而 `block()` 会把 head Attempt（可能是 Host A 正在执行的）置 FAILED 并关闭其 Session。 |
| 可复现证据 | `CODE_PATH`，未在独立副本启动双 Host 实测。代码路径与错误分支明确；4D 的“10 次重启”是顺序重启，不构成并发证明。 |
| 最小修复建议 | 1) 在现有 SQLite 中新增最小 Host lease（owner/hostInstanceId/expiresAt + CAS 续租），或统一要求所有 Host 入口使用同一文件锁；2) `TaskContinuationDriver` 只有在持有 lease 时才能 pump；3) `block()`/`attempts.moveIn`/`closeSession` 增加 execution owner 校验：非本 Host 创建的 Attempt 不得被失败/关闭；4) `ensureBuilderSession` 遇到 `CREATING` 时应等待/重读，而不是用 null SessionId 调 `attempts.start`。 |
| 必要测试 | 双 Host 同 DB：A 开始执行 Task 后启动 B；断言 B 不启动重复 Provider 请求、不改变 A 的 Attempt/Task/Session 状态、不关闭 A 的 Session；B 退出后 A 正常完成。 |
| 解决后的验收标准 | 第二个 Host 无法获得 lease 时拒绝 pump（明确 `HOST_LEASE_HELD`）；非 owner 的任何 block/close 操作被拒绝并记录；Task/Attempt 状态只由 owner 推进。 |
| 是否阻断 Production Ready | **是**（生产多进程/重启场景） |

---

## 3. P1 — Reviewer 是本地确定性 fixture，Formal 是 TEST_ONLY proof host

| 项 | 内容 |
|---|---|
| 优先级 | **P1**（阻断“生产正式验收”声明；受控工程验收可保留） |
| 影响功能 | Task Gate 的独立语义审查、Milestone/Project 正式验收可信性 |
| 代码/证据路径 | `tests/fixtures/phase4c1-model-servers.ts:247-273`（`reviewModeByTask` 默认 `pass`）；`tests/live/night-dev-host.ts:121/206`；`night-host.json:21-24`；`src/application/delivery/formal-fake.ts:8-13`（TEST_ONLY）；`src/application/delivery/fake-host-proof.ts:19-33`；DB `REVIEW_REPORT` 3 条 PASS，`provider_response_evidence_id` 指向本地 fixture；`command_receipts` 中 5 条 formal 记录（integration/M1/M2/INTEGRATION/project）的 `trustScope` 均为 `FREE_PROVIDER_TEST` |
| 问题根因 | Gate 只要求 `resultSet.reviewVerdict === 'PASS'` 和合法的 provider response 证据，不能区分“真实独立 Reviewer”与“配置为 PASS 的本地 fixture”。4F 的 Formal proof 机制虽然是真实的（快照、任务头、固定检查），但 trust scope 明确是测试域，没有 production scope。 |
| 可复现证据 | `PROVEN`（代码 + DB + night-host 配置）。不是“验收完全伪造”；是“独立审查/生产信任不成立”。 |
| 最小修复建议 | 二选一：A) 生产验收要求 Reviewer 使用独立 Provider/独立模型，并在 acceptance 记录中记录 `reviewer_provider`、`reviewer_model`、`reviewer_evidence_source`，拒绝本地 fixture；B) 若继续使用 fixture，则 Gate 必须记录 `REVIEWER_SIMULATED`，并禁止该结果单独满足 `reviewerRequired`；Formal scope 不得在缺少生产 verifier 时升级为生产验收。**不要仅修改类名/文案。** |
| 必要测试 | 注入 `reviewModeByTask=pass` 的 fixture：断言 Task 不能进入自动 ACCEPTED（或明确标记 SIMULATED 并要求人工）；注入真实 Reviewer 失败：断言 Gate 拒绝；断言 Project READY 只在生产 scope + 全部 Milestone 通过时产生。 |
| 解决后的验收标准 | 自动 ACCEPTED 的 Task 必须有非 fixture 的 Reviewer 证据；或所有 fixture Reviewer 的 Task 都只能到人工复核；Formal receipt 明确记录 trust scope，生产 scope 未实现时不得输出 PRODUCTION_READY。 |
| 是否阻断 Production Ready | **是** |

---

## 4. P1 — 人工批准没有身份认证

| 项 | 内容 |
|---|---|
| 优先级 | **P1**（阻断生产批准链） |
| 影响功能 | PlanVersion 激活、Project 最终批准、权限变更 |
| 代码路径 | `tests/live/night-dev-setup.ts:100`（`actor: 'human:phase4f-owner'`）、`:155`（`core.approveVersion(..., human:${approval.approvalId})`）；`src/application/autonomy/plan-proposal.ts` 的 approval receipt |
| 问题根因 | 审批 actor 是调用方传入的字符串，未绑定 OS 身份、签名、MFA 或工单；任何能运行 setup/CLI 的本地进程都能写入。 |
| 可复现证据 | `PROVEN`（代码）；4F 文档也标注 `HUMAN_IDENTITY_AUTH_NOT_VERIFIED`。 |
| 最小修复建议 | 为 Plan/Project 批准增加最小可验证身份：OS 登录令牌（Windows `GetTokenInformation`/SID）+ 一次性批准票据（签名/HMAC，密钥不落库）或外部工单 ID；审批记录保存身份指纹与票据 hash；裸 `human:` 字符串不再具备批准效力。 |
| 必要测试 | 伪造 actor 字符串不能批准；过期/重放票据不能批准；只有当前登录用户的签名票据可通过；审计记录可追溯到 SID/票据。 |
| 解决后的验收标准 | 无身份票据的批准一律 `HUMAN_IDENTITY_REQUIRED`；Project READY_FOR_HUMAN_ACCEPTANCE 只能由已认证身份转为正式 ACCEPTED。 |
| 是否阻断 Production Ready | **是** |

---

## 5. P2 — 成本归属、模型标识与 Night Report 一致性

| 项 | 内容 |
|---|---|
| 优先级 | **P2**（不阻断执行；误导生产运营/计费审计） |
| 影响功能 | CostReport、Ledger Role/Model 维度、Night Report Delivery 段 |
| 代码/证据路径 | `src/application/providers/egress-gateway.ts:306-310`（无 `executionRoleId`）；`src/application/execution/budget.ts:139/160/180`（仅 `op.executionRoleId` 写 roleId）；`src/application/autonomy/cost-report.ts:73-79/107/127/135/136/148`；`tests/live/night-dev-host.ts:196-197`（`provider_model_id = approved_model_value`）；`tests/live/night-dev-setup.ts:64`；DB：28 条 Builder SETTLE roleId=null；4 条 PM/Reviewer `modelId='["modelscope","Qwen/Qwen3.8-27B"]'`；`night-report.md` Delivery UNKNOWN |
| 问题根因 | 1) Egress Operation 没有 Role 归属，Ledger 无法写 roleId；2) `defaultModel`/`provider_model_id` 使用了 `["provider","model"]` 的 JSON 数组字符串；3) CostReport 的 delivery 完全由调用方传入，夜间 harness 没有传；4) 成本报告硬编码 “SIMULATED CONTROLLED FAKE”。 |
| 可复现证据 | `PROVEN`（DB + 文件）。 |
| 最小修复建议 | 1) `BudgetService` 在 `op.executionRoleId` 缺失时回退到 `attempt.assignedRole`（Builder/Reviewer），写 Ledger `roleId`；或在 Egress `prepare` 传 `executionRoleId`（不要伪造 Invocation）。2) 模型 profile 使用 `provider`/`model` 两个字段，禁止把 opaque model value 当 `modelId`；CostReport 对已知 opaque 值解析或标记 `OPAQUE_MODEL_VALUE` 而不是当模型名。3) CostReport 从持久 Milestone/Formal receipt/Integration acceptance 推导 `delivery`；不要依赖调用方传 null。4) 按 `pricingSource`/`usage_source` 输出：`FREE_TIER_NO_METERED_PRICE`、`PROVIDER_RESPONSE`、`LOCAL_DETERMINISTIC_FIXTURE`，不要统一写 “Controlled Fake”。 |
| 必要测试 | 28 条 Builder SETTLE 全有 `roleId=builder`；无 `["..."]` modelId；Night Report Delivery 与 DB ACCEPTED/READY 一致；付费/免费/本地 fixture 三种来源分别显示；UNKNOWN 不归零。 |
| 解决后的验收标准 | CostReport role/task/attempt 归属与 Ledger 一致；models 列表无 JSON 数组字符串；Delivery 段与持久状态一致；成本来源文案准确。 |
| 是否阻断 Production Ready | 否（但阻断“成本报告可信”声明） |

---

## 6. P2 — PAUSE 不中止在途 Provider 请求

| 项 | 内容 |
|---|---|
| 优先级 | **P2**（操作语义/可观测性） |
| 影响功能 | 人工暂停、成本控制、夜间运维 |
| 代码路径 | `tests/live/night-dev-host.ts:303-317`：`STOP` 调用 `egress.cancelLive('HOST_CANCELLED')`；`PAUSE` 只 `continuation.stop()` + 120s 等待；`src/application/autonomy/continuation.ts:193-194`（stop 仅置 active=false） |
| 问题根因 | PAUSE 被实现为“drain 当前 Task”，而不是“中止当前 Provider 调用”；状态仍显示 `PAUSED`，在途 DSH Session 仍可继续发起 MODEL_INVOCATION。 |
| 可复现证据 | `CODE_PATH`，未用真实 Provider 重跑暂停实验（避免额外外部请求）。 |
| 最小修复建议 | 明确二选一：A) PAUSE 立即 `cancelLive('PROJECT_PAUSED')`，Operation 保持 UNKNOWN，Reservation 不归零；B) 保留 drain 语义，但状态改为 `DRAINING`，并在报告中显示在途 Operation/Session；PAUSE 后不得创建新的 MODEL_INVOCATION Reservation。 |
| 必要测试 | PAUSE 后 100ms 内断言无新增 `MODEL_INVOCATION`/Reservation；在途请求最终进入 SUCCEEDED/FAILED/UNKNOWN；报告显示 DRAINING/PAUSED 与 live_requests；Resume 后不重发旧 UNKNOWN。 |
| 解决后的验收标准 | 运维可以确定“暂停后是否还会产生费用”；状态与真实在途请求一致。 |
| 是否阻断 Production Ready | 否（但阻断“暂停可控成本”声明） |

---

## 7. P2 — Egress 每请求全量扫描 Evidence（长期 O(n²)）

| 项 | 内容 |
|---|---|
| 优先级 | **P2**（长期运行性能） |
| 影响功能 | 长夜间运行、每模型请求延迟、Evidence I/O |
| 代码路径 | `src/application/providers/egress-gateway.ts:409-420`：`checkCaps` 先读取全部 `PROVIDER_EGRESS_REQUEST`，逐条 `evidence.inspect`（读 blob/校验 hash），然后才在 MONITOR_ONLY 返回 allowed。 |
| 问题根因 | 计数依赖全量历史 Evidence 扫描；MONITOR_ONLY 没有在扫描前短路。 |
| 可复现证据 | 代码审查；4F 28 条请求无感，未做数千条压测。`POTENTIAL_RISK_NOT_REPRODUCED`（性能量级未实测）。 |
| 最小修复建议 | 1) MONITOR_ONLY 在读取 Evidence 前直接返回 allowed；2) LIMIT_ENFORCED 使用持久计数器（prompt/attempt/task/run），或在现有 DB 中用 receipt/索引查询，不解析 blob；3) 保留每次请求的 Reservation/Operation 语义不变。 |
| 必要测试 | 构造 1k/10k 条历史 PROVIDER_EGRESS_REQUEST，断言新请求延迟不随历史线性增长（或至少不读 blob）；LIMIT_ENFORCED 计数仍准确、不可绕过。 |
| 解决后的验收标准 | MONITOR_ONLY 请求路径 O(1)；LIMIT_ENFORCED 的 4 个计数与 Ledger/Operation 一致；无新增第二套账本。 |
| 是否阻断 Production Ready | 否 |

---

## 8. P2 — 并发测试 flake（已复现）

| 项 | 内容 |
|---|---|
| 优先级 | **P2**（测试可靠性；不是产品计费/状态缺陷） |
| 影响功能 | CI 可信度、1164/1164 的稳定性 |
| 代码路径 | `tests/integration/model-gateway.test.ts:47`（`timeout: 1000`）、`:54-57`（200×5ms 等待后断言 `f.calls()===1`）；`dist/tests/integration/model-gateway.test.js:126` |
| 问题根因 | 非 `timeout` 模式（如 `missing`）也使用 1s 请求超时；3 个测试文件并发、CPU 竞争时，请求可能在到达上游 handler 前超时；Gateway 正确地将未确认发送/结果标为 UNKNOWN 且不重发，但测试仍期望 `calls=1`。 |
| 可复现证据 | `PROVEN`：本审计 3 文件 × 3 轮压力，第 3 轮失败；`openai: missing retains unknown liability without resend`，`0 !== 1`，`b.unknown=1`、`op=UNKNOWN`、`calls=0`。egress-gateway 的偶发 502 本次 3 轮未复现，保持 `FLAKE_ROOT_CAUSE_UNCONFIRMED`。 |
| 最小修复建议 | 1) 仅对 `mode==='timeout'` 使用短 timeout（如 20ms）；其他模式使用足够长的 timeout（如 10s）或等待上游 handler 收到请求；2) 等待终态时输出 `op.status`/`calls`/`b.unknown` 诊断；3) 不要用“增加重试/整体超时”掩盖业务断言；4) 保持“UNKNOWN 不重发”的产品断言。 |
| 必要测试 | 10 轮 3 文件并发压力全绿；`timeout` 模式仍断言 UNKNOWN/不重发；`missing` 模式等待真实上游调用后断言终态。 |
| 解决后的验收标准 | 10 轮并发压力无失败；失败时诊断可定位到请求/终态；无业务断言被放宽。 |
| 是否阻断 Production Ready | 否 |

---

## 9. P3 — Free Provider overlay 的 TOCTOU 与可观测性

| 项 | 内容 |
|---|---|
| 优先级 | **P3** |
| 影响功能 | DSH overlay 完整性、长期运维 |
| 代码路径 | `src/application/canary/free-provider.ts:99-105`（写 patch 后 inspect 一次）；`tests/live/night-dev-host.ts:129-136`（生成 proof）；`src/application/agents/live-guard.ts:38-50`（校验 proof 与 authorization，不重新读文件） |
| 问题根因 | proof 绑定 patch sha256，但 DSH 启动时读取 patch 文件；Host 没有在每次 spawn 前重新 hash 该文件。 |
| 可复现证据 | `CODE_PATH`；未做恶意替换 patch 的实测。 |
| 最小修复建议 | 在 `SessionProcessAdapter.createSession` 前重新读取 `runtimeConfig.patchPath`，计算 sha256 并与 `freeProviderProof.patch_sha256` 比较；不匹配则拒绝 spawn。 |
| 必要测试 | 篡改 patch 后 spawn 被拒绝；正常 patch 通过；不影响真实 DSH 启动。 |
| 解决后的验收标准 | overlay 文件与 proof 不一致时 Host 拒绝启动 DSH；错误可见。 |
| 是否阻断 Production Ready | 否 |

---

## 10. P3 — 可观测性与追溯性

| 项 | 内容 |
|---|---|
| 优先级 | **P3** |
| 影响功能 | 长期夜间运行、事故复盘、审计 |
| 代码/证据路径 | Host 根目录无 Git 基线；`night-status.json` 不含 Evidence/DB 大小；CostReport 不暴露 pricingSource 明细；`checkCaps` 无计数器指标 |
| 最小修复建议 | 1) 为 Host 源码建立可追溯 commit/tag（当前不是 Git 仓库）；2) Status 增加 Evidence 数量/大小、DB/WAL 大小、Fence 状态、UNKNOWN 列表；3) CostReport 输出 pricingSource/usageSource 汇总。不新增第二套状态机。 |
| 必要测试 | Status/Report 字段存在且来自持久状态；无新增写入路径。 |
| 解决后的验收标准 | 运维可在不查 SQL 的情况下看到资源/费用/UNKNOWN 概况；审计可绑定 commit。 |
| 是否阻断 Production Ready | 否 |

---

## 汇总：阻断性与顺序

| 顺序 | 项 | 级别 | 是否阻断 Production Ready |
|---|---|---|---|
| 1 | OS 边界（组级 Deny + 真实复测 + Host 门禁） | P0 | **是** |
| 2 | Host 单一所有权/lease + 非 owner 不得 block/close | P1 | **是**（生产多进程） |
| 3 | Reviewer 独立性 / Formal 生产信任 | P1 | **是**（生产验收声明） |
| 4 | 人工身份认证 | P1 | **是** |
| 5 | 成本归属/模型标识/Delivery 报告 | P2 | 否 |
| 6 | PAUSE 语义 | P2 | 否 |
| 7 | Egress 计数 O(n²) | P2 | 否 |
| 8 | 并发测试 flake | P2 | 否 |
| 9 | Overlay TOCTOU | P3 | 否 |
| 10 | 可观测性/Git 基线 | P3 | 否 |

**最小生产准入门槛（建议）**：1 + 2 + 3 + 4 全部完成，且 5/6/7/8 有测试证据；9/10 可在生产运行前补齐。完成前保持 `NOT_READY`，仅在受控沙箱继续。

**不推荐的修复方式：**
- 不要通过改报告文案把 `UNKNOWN`/`UNATTRIBUTED` 显示成正常；
- 不要通过提高 timeout/重试次数让测试变绿；
- 不要用内存锁替代 SQLite Fence/Host lease；
- 不要为生产隔离新建第二套 Orchestrator/Budget/EventEngine；
- 不要在未重新验证 OS 有效权限的情况下宣称 `PRODUCTION_OS_SECURITY_VERIFIED`。
