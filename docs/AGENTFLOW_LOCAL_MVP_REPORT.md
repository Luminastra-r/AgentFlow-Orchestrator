# AgentFlow — 本地轻量 MVP 收口报告

**STATUS：`LOCAL_MVP_PARTIAL`**

代码路径已完整打通并通过测试，但本机**没有任何 Provider 凭证**（`MODELSCOPE_API_KEY` / `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` 均缺失），因此"两个真实 LLM 完成两个 Task 的实际交付"**未执行**。按本轮要求，缺失的真实模型验证标记 PENDING，未用 Fixture 冒充成功。

本轮没有继续扩张安全基础设施：Phase 5C 的账户/ACL/密钥/网络能力保留为 `ISOLATED` 可选模式，不再阻断本地可信开发。

---

## 1. 当前 DSH 集成方式

**结论：外部 Companion（Sidecar），不是 DSH 内部插件。**

| 评估项 | 结论 |
|---|---|
| 是否复用现有 DSH Session 与工具 | 是。通过已投产的 ACP（NDJSON over stdio），DSH 仍是唯一执行器 |
| 是否容易安装配置 | 是。AgentFlow 只是一个 Node CLI + 本机 SQLite，无需改 DSH 安装 |
| 是否支持多个 LLM | 是。Planner/Reviewer 走 Host 的 ModelGateway，Builder 走 DSH overlay 指向本机 Egress |
| 是否需要修改 DSH 源码 | 否。只用一个 `--patch` overlay 改写 provider 指向 |
| 是否减少重复进程/上下文 | 是。Builder 的 Session 按 Task 复用，不新建第二套 Agent 循环 |

不把 AgentFlow 做成 DSH 内部插件的原因：ACP 集成已在 Phase 4F 用真实夜间运行验证过；改成内部插件需要改 DSH 源码并承担其发布节奏，收益不抵成本。

**没有实现的东西**（按要求）：没有自建代码编辑器、文件搜索器、终端工具或 Agent 循环。文件读写、搜索、补丁全部由 DSH 提供。

### 调用链

```
agentflow plan
  └─ Planner (ModelGateway → Provider A)          ← 生成 Plan Proposal

agentflow approve                                  ← 一次人工批准（绑定 plan hash）

agentflow run
  └─ Host (EventEngine + TaskContinuationDriver)
       ├─ Builder  → DSH Session → Egress Gateway (127.0.0.1) → Provider B
       ├─ 测试     → Host 以 pinned-test 字节选中并执行
       ├─ Reviewer → ModelGateway → Provider A（或 C）
       └─ Gate / Formal / Git Integration
```

Planner 与 Reviewer 用同一个 LLM 是允许的：独立性是**执行独立**，不是厂商多样。

---

## 2. 安装与启动步骤

前提：Node ≥ 24、一个已安装的 DSH、一个 Git 仓库、至少一个 Provider 凭证。

```bash
# 1) 构建一次
npm run build

# 2) 生成配置骨架
npm run agentflow -- init --name my-project --repo /path/to/repo

# 3) 编辑 agentflow.config.json（见 §3），然后设置凭证环境变量
export DEEPSEEK_API_KEY=...
export OPENAI_API_KEY=...

# 4) 生成计划（一次 Planner 调用）
npm run agentflow -- plan

# 5) 人工审核任务拆分，然后批准一次
npm run agentflow -- approve

# 6) 启动
npm run agentflow -- run

# 7) 观察与控制
npm run agentflow -- status
npm run agentflow -- pause | resume | stop
npm run agentflow -- report
```

用户**不需要**手写：角色合同、预算账户、worktree 列表、egress overlay、DSH patch、evidence 目录。这些由 `plan` 与 `run` 生成。

`run` 之后不再需要逐 Task 发送 Prompt：Driver 持续选择合法 READY Task，直到 Formal 达到 `READY_FOR_HUMAN_ACCEPTANCE` 或需要人工决策。

---

## 3. 两模型 / 三角色配置示例

`agentflow.config.json` 中唯一与模型有关的部分：

```json
{
  "mode": "LOCAL_TRUSTED",
  "acceptSharedPrincipalRisk": true,
  "models": {
    "planner":  { "providerId": "openai",   "baseUrl": "https://api.openai.com/v1", "protocol": "openai-completions", "credentialEnv": "OPENAI_API_KEY",   "model": "gpt-4o-mini" },
    "reviewer": { "providerId": "openai",   "baseUrl": "https://api.openai.com/v1", "protocol": "openai-completions", "credentialEnv": "OPENAI_API_KEY",   "model": "gpt-4o" },
    "builder":  { "providerId": "deepseek", "baseUrl": "https://api.deepseek.com",  "protocol": "openai-completions", "credentialEnv": "DEEPSEEK_API_KEY", "model": "deepseek-chat" }
  }
}
```

- 省略 `reviewer` 时自动复用 `planner`（最常见的两模型配置）。
- 三个角色可以用三个不同厂商，也可以只用两个模型。
- 每个角色的路由在 `plan` 阶段写死为 `FIXED_MODEL`，不启用自动 fallback，避免悄悄切换模型。
- `plan` 会把 role contract 的 `allowed_profile_ids` 指向 Planner 的 profile，Builder 的执行后端固定为 `AGENT_ADAPTER`。

---

## 4. LOCAL_TRUSTED 与 ISOLATED 差异

| 维度 | LOCAL_TRUSTED（默认） | ISOLATED（可选） |
|---|---|---|
| 运行身份 | 当前登录用户 | Host + 独立 `AgentFlowWorker` |
| 管理员权限 | 不需要 | 一次性 provisioning |
| 计划批准 | `approve` 写本地 durable 记录（绑定 plan hash） | DPAPI 封存的签名 receipt |
| OS 主体证明 | 无（明确披露） | 必须 `boundary-proof.json` 且 `SEPARATED_PRINCIPAL` |
| 网络 ACL | 无 | 仍需人工证明（`NETWORK_ISOLATION_NOT_VERIFIED` 依旧保留） |
| Workspace 限定 | ✅ | ✅ |
| allowed_write_paths | ✅ | ✅ |
| Tool permission / Patch Admission | ✅ | ✅ |
| UNKNOWN 不盲重发 | ✅ | ✅ |
| Fence / Git 范围 / Artifact / Gate | ✅ | ✅ |
| 适用场景 | 个人本地开发、单用户 VPS、可信仓库 | 需要在不可信代码上执行时 |

**LOCAL_TRUSTED 明确不提供 OS 级沙箱。** 当用户拥有整机文件系统权限时，工具级约束不能替代 OS 权限。这一点通过强制字段 `acceptSharedPrincipalRisk: true` 写入配置，避免被误解。

两种模式共用同一 `assembleProductionHost`、同一 EventEngine、同一 Driver、同一 Egress Gateway；差异只在 Gate 1（是否需要主体证明）与 Gate 2（批准产物形态）。没有第三套运行框架。

---

## 5. 实际 LLM 调用记录

**无。**

| 项 | 值 |
|---|---|
| 真实 Planner 调用 | 0（`MODELSCOPE_API_KEY` 等均未设置） |
| 真实 Builder 调用 | 0 |
| 真实 Reviewer 调用 | 0 |
| 使用 Fixture 冒充 | **没有** |

计划生成链路用 `bootstrapProject` 的 `generateOverride` 测试接缝验证（见 §9 的 `5D-1`），该接缝在 `docs`/代码中明确标注为 test-only，且 CLI 的 `plan` 命令**不接受**任何 override 参数——生产路径无法注入假答案。

---

## 6. 自动开发及验收结果

**未执行**（无凭证）。

已完成的是"除了模型调用之外的每一段"：

| 环节 | 状态 | 证据 |
|---|---|---|
| 配置 → Project/Plan/Role/Budget 生成 | 已验证 | `5D-1` |
| PlanVersion 内容哈希与审批绑定 | 已验证 | `5D-3` |
| Host 在缺批准时 fail-closed | 已验证 | `5D-2` |
| 批准后越过 Gate 继续装配 | 已验证 | `5D-2` |
| 双 Host 真实进程租约争用 | 已验证 | `5C-D1..D4` |
| Reviewer 生产门禁（拒 fixture） | 已验证 | `5C-C1..C5` |
| 真实 DSH 执行 → 落盘 → 测试 → Review → 第二 Task | **PENDING** | 需凭证 |

---

## 7. 人工介入次数

设计目标是"一次批准 + 最终验收 = 2 次"。

本轮**未发生**真实运行，因此实际计数为 0。已消除的介入点：

- 不再逐 Task 复制 Prompt（Driver 自动接续）
- 不再手工构造 worktree / overlay / patch（`plan` + `run` 生成）
- 不再手工写 role contract / budget account
- Reviewer 通过后自动推进下一 Task 与下一 Milestone

仍需要人工的：批准计划、处理 `BLOCKED` / `HUMAN_ACTION`、最终验收。

---

## 8. 模型请求与 Token

**无真实请求，故无 Token 记录。** 这是本轮与 `LOCAL_MVP_PASS` 之间唯一的实质差距。

计费与归属链路已就位且沿用既有实现：

- Builder 请求经 Egress Gateway 逐请求记账（`PROVIDER_EGRESS_REQUEST` / `RESULT`）
- Planner/Reviewer 请求经 ModelGateway 记账，`executionRoleId` 区分角色
- `agentflow report` 按角色聚合 `inputTokens` / `outputTokens`
- 未识别来源的用量保持 `UNKNOWN`，不归零
- 定价当前为 `OPERATOR_DECLARED_PRICING_PENDING`，即成本数字来自 provider 返回的 usage，价格需用户声明后才换算成金额

---

## 9. 测试结果

```
npm run build      PASS
npm run typecheck  PASS
npm test           1210/1210 PASS（原 1206 + 本轮新增 4）
```

本轮新增测试：

| 测试 | 覆盖 |
|---|---|
| `5D-1` | 一次 Planner 调用生成 2 Task 计划、4 个角色合同、4 个预算账户；state 能round-trip 成合法 Host 配置 |
| `5D-2` | LOCAL_TRUSTED 在缺操作者批准时拒绝启动；批准后越过 Gate；换 hash 不解锁 |
| `5D-3` | 本地批准绑定 plan 内容哈希，重复批准幂等 |
| `5D-4` | LOCAL_TRUSTED 必须显式接受"共享主体"风险；ISOLATED 缺 Worker/boundary 被拒 |

已有 1206 项测试保留，未降低任何断言。

---

## 10. 尚未完成的功能

| 项 | 状态 | 说明 |
|---|---|---|
| 真实两模型端到端交付 | **PENDING** | 缺凭证；提供后按 §2 六步即可执行 |
| 真实 Reviewer 参与验收 | **PENDING** | 同上；Gate 已强制拒绝 fixture |
| 夜间跨窗口长期运行 | PENDING | 需凭证 + 时间窗 |
| `ISOLATED` 模式启用 | 可选 | 需一次管理员 provisioning；不影响 LOCAL_TRUSTED |
| 网络出口隔离 | 未实现 | 明确不做，标签保留 |
| 验收后 READY 自动撤销（J-5） | 未完成 | 变更工作区后仍可能显示旧 READY |
| Evidence 归档策略 | 未完成 | 无 retention，只报告体积 |
| 付费账单对账 | 未完成 | 需要真实付费凭证的 Canary |

---

## 11. 本轮代码变更

| 文件 | 作用 |
|---|---|
| `src/agentflow-cli.ts` | 统一命令：init / plan / approve / run / status / pause / resume / stop / report |
| `src/agentflow/config.ts` | 用户唯一需要手写的配置 → Host 配置的映射 |
| `src/application/setup/bootstrap.ts` | 一次 Planner 调用 → Project/Plan/Roles/Budgets/PlanVersion |
| `src/application/agents/declaration-adapter.ts` | 只声明能力的 adapter，让 `plan` 不依赖测试树 |
| `src/application/security/local-approval.ts` | LOCAL_TRUSTED 的 durable 批准记录（非签名，绑定 hash） |
| `src/host/config.ts` | 新增 `mode`、`models`、`acceptSharedPrincipalRisk`；ISOLATED 才要求 boundary/worker/sealed |
| `src/host/production-host.ts` | 双模式 Gate 分支 + 三角色模型路由 |

---

## 12. 结论

```
PHASE:  LOCAL_MVP
STATUS: LOCAL_MVP_PARTIAL
```

- **产品方向已纠偏**：AgentFlow 现在是"DSH 的多模型协调 Companion"，不是独立 Agent 平台。
- **LOCAL_TRUSTED 可用**：不需要管理员、不需要额外 Windows 账户、不需要审批密钥；Workspace/Tool/Gate/UNKNOWN/Fence 全部保留。
- **自动化边界清晰**：计划生成 → 一次批准 → 自动执行 → 自动审查 → 自动推进，中间不需要逐 Task 搬运。
- **唯一缺口是凭证**：真实两模型闭环未跑，因此不能宣称 `LOCAL_MVP_PASS`，也不能宣称任何高安全等级认证。

补齐凭证后，§2 的六条命令即可产出 `LOCAL_MVP_PASS` 所需证据（真实 Planner 输出、真实 Git diff、真实测试报告、真实 Reviewer 结论、按角色 Token 统计）。
