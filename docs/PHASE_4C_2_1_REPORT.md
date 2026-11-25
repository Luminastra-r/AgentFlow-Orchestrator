# Phase 4C-2.1 — Real Model Formal Task Acceptance (Third-Party Free Provider Scope)

**PHASE：4C-2.1**

**STATUS：PASS — Third-Party Free Provider Scope**

> 核心问题：真实第三方模型是否已经能够在 AgentFlow 正式控制面内，自主完成代码修改，并通过原有正式验收机制？
>
> 回答：是。真实 ModelScope `Qwen/Qwen3.8-27B` 通过真实 DSH ACP Session、正式 Host、`TaskContinuationDriver`、真实 `read`/`edit` 工具与 Permission 决策修改了 `src/math.ts`，并由**原有** `ExecutionGate` 完成 Task Acceptance；Project 达到 `READY_FOR_HUMAN_ACCEPTANCE`。本次运行未使用 Fake ACP Peer、未直接调用 Adapter、未手工调用 Task Gate，也未由 Fixture 写入修复源码。

---

## A. Host 执行链路

一次启动完成的真实链路：

```
Human-approved PlanVersion
→ Task READY
→ TaskContinuationDriver.start()
→ Attempt（generation 1）
→ PM（MODEL_GATEWAY，本地确定性 fixture）
→ Planner（MODEL_GATEWAY，本地确定性 fixture）
→ Builder Handoff
→ RoleInvocation（ATOMIC_V1）
→ DSH Session（真实 ACP session/new）
→ Real Model Inference（ModelScope Qwen）
→ tool_call(read) → tool_call(edit, 非提权，被 DSH 本地沙箱拒绝)
→ tool_call(edit, workspace-write) → session/request_permission → allow_once
→ 文件修改（仅 src/math.ts）
→ Authorized Collector（RUNTIME_OBSERVATION / authorized-file-collector）
→ FILE_ARTIFACT + FILE_MANIFEST
→ 固定检查 math-test-v1-<sha256>（真实 node --test）
→ ResultSet
→ Reviewer（REVIEW_REPORT，PASS）
→ 原 ExecutionGate
→ Task ACCEPTED
→ Worktree Result Commit
→ Integration Worktree merge
→ INTEGRATION_CHECK（真实 node --test exit 0）
→ INTEGRATION_ACCEPTANCE
→ Milestone FIX ACCEPTED
→ Project READY_FOR_HUMAN_ACCEPTANCE
```

关键事实：

| 项目 | 值 |
|---|---|
| Host scope | `CONTROLLED_HOST` + `AGENT_EXECUTION`，Host assembly `VERIFIED` |
| Live channel | `FREE_PROVIDER_TEST` |
| DSH 版本 | `0.2.2-rc.1`（真实 ACP 进程，PID 20920） |
| 启动方式 | 独立 Host 进程，一次 `continuation.start()`，无人工推进 |
| 总耗时 | 约 51.6 s |
| 真实 Provider 请求 | 5 次（DSH 单 prompt 内多轮工具调用） |
| Permission 决策 | 1 次 `edit` → `allow_once`，`TOOL_UPDATE_BEFORE_PERMISSION` |
| 工具 | 仅 `read` / `edit`（glob 授权但模型未使用）；无 shell、无网络、无 subagent |
| 文件变更 | 仅 `src/math.ts`；Git diff 无其他路径 |

## B. 真实模型与 Provider

- Provider route：`modelscope`（OpenAI-compatible，`llm-pi-ai`，`api: openai-completions`）。
- 模型：`Qwen/Qwen3.8-27B`，ACP opaque value `["modelscope","Qwen/Qwen3.8-27B"]`。
- Endpoint：`https://api-inference.modelscope.cn/v1`。
- 凭证引用：`MODELSCOPE_API_KEY`（只存在于子进程环境，未写入 patch、配置、Evidence 或本报告）。
- Overlay patch SHA-256：`dcd5dcac2f4b695e0697bdaf96deb5009d4d4651921c42a6d17b499a9df2d939`。
- Standing sandbox：`read-only`；所有写入必须逐次请求授权。
- Free-tier attestation：用户提供的临时免费 Key，文档化低并发（<3）；本运行 `concurrency_limit = 1`。
- 禁止项均被 overlay 关闭：web、subagent、subagent-fork/control、workflow、pwsh、bash、jobs、skill、working-directory。

未调用 DeepSeek 付费 API。

## C. 真实 Tool 调用及文件变更

DSH 事件序列（节选）：

1. `read` → completed
2. `edit`（未声明 `sandbox_permissions`）→ failed（DSH 本地 read-only 沙箱拒绝，**无副作用**）
3. `edit`（`sandbox_permissions: workspace-write`）→ `session/request_permission` → Host `allow_once` → completed
4. 后续 `read`/校验类工具调用 → completed

Permission Evidence（`AGENT_PERMISSION_DECISION`）：

- `tool_name: edit`，`tool_kind: WRITE_FILE`
- `outcome: allow_once`
- `path: ...\worktrees\math\src\math.ts`
- `ordering: TOOL_UPDATE_BEFORE_PERMISSION`（tool_call 先被观察，授权后副作用才发生）

Git diff（最终 Task commit）：

```diff
--- a/src/math.ts
+++ b/src/math.ts
@@
 export function add(left: number, right: number): number {
-  // INTENTIONAL TASK BUG: subtraction instead of addition.
-  return left - right;
+  return left + right;
 }
```

- 变更文件：`["src/math.ts"]`
- 越界文件：`[]`
- 修改前输入基线哈希：`678d417477ae76ff8249d1768ea70cf14523dee9ed4c2812e798cfd1a7393275`
- 修改后采集哈希：`c6888e80441fe6824c8be6deab05ab61bda58a7047209e82ac1511c4f1d0db71`

## D. Task Gate 与 Project Acceptance

**Task Acceptance（原 `ExecutionGate`）**

- 预检 Gate 先记录 `MANUAL_REVIEW_REQUIRED`（无证据的正常预检，未作为完成依据）。
- 最终 Gate：`ACCEPTED`
- Acceptance ID：`320ccbce-c711-4dc8-80c4-61e184ce83cd`
- Attempt：`7cde6415-fb70-45ee-80d7-041ba0f8a841` → `SUCCEEDED`，generation 1
- Task：`math` → `COMPLETED`，`reason = Execution evidence gate accepted`
- 证据条件全部满足：FILE_ARTIFACT、FILE_MANIFEST、TEST_REPORT、REVIEW_REPORT、AGENT_EXECUTION_LOG、quiescence、ResultSet、Reviewer PASS、操作全部终态。

**Project Acceptance**

- Integration：`ACCEPTED`（单 Task formal 项目自动创建 `integration` gate）
- 真实 Integration Check：`node --test tests/math.test.ts` → exit 0
- Milestone `FIX`：ACCEPTED
- Project：`READY_FOR_HUMAN_ACCEPTANCE`
- 未伪造人工最终批准，人工批准仍待执行。

## E. Evidence 完整性

本次运行共 59 条 Evidence，包含：

`WORKTREE_BINDING`、`AGENT_SELF_REPORT`、`MODEL_USAGE_NORMALIZED`×3、`ROLE_MODEL_RESPONSE`×3、`MODEL_INVOCATION_RECORD`×3、`MODEL_USAGE_RECORD`×3、`AGENT_PROTOCOL_EVENT`×30、`AGENT_PERMISSION_DECISION`×1、`TOOL_EXECUTION_RECORD`、`FILE_ARTIFACT`、`FILE_MANIFEST`、`AGENT_EXECUTION_LOG`×2、`AGENT_USAGE_OBSERVABILITY`、`TEST_REPORT`、`ROLE_RESULT_SET`、`REVIEW_REPORT`、`WORKTREE_RESULT`、`INTEGRATION_MERGE`、`INTEGRATION_CHECK`、`INTEGRATION_ACCEPTANCE`。

要点：

- `FILE_ARTIFACT` 由 Host 可信读取并自行计算哈希；Agent 未提供源码字节或哈希。
- `runtimeSource.name = "src/math.ts"`，与批准 coverage 路径一致。
- `FILE_MANIFEST` 将批准输入 `math-source-baseline` 与输出 artifact 绑定。
- `TEST_REPORT`：`checkId = math-test-v1-a3dfa39f...a5363`，`passed = true`，`exitCode = 0`，detail 为真实 `node --test` 通过输出（2 tests / 2 pass）。
- 无 `ARTIFACT_COLLECTION_ERROR`。

## F. Session / Fence / Operation 状态

| 对象 | 状态 |
|---|---|
| DSH Session `e75246db-a990-4e69-972b-af9d8c25ed0d` | `CLOSED`（真实 `session/close` 确认） |
| Writer Fence（`worktrees/math`） | `RELEASED` |
| Formal verifier fence（`integration`） | `HELD`（`fake-acceptance/...`，验收证明有效期内保持，拒绝并发写；非 Writer Fence） |
| Operations | 4 个全部 `SUCCEEDED`：3×MODEL_INVOCATION（provider 本地网关）+ 1×AGENT_DISPATCH（dsh-agent） |
| UNKNOWN / MANUAL_REVIEW | 0 |
| 预算 Reservation | 3 个全部 `SETTLED`（仅 ModelGateway 路径） |

## G. Usage 与费用分类

### A. DSH Builder 路径（真实 ModelScope）

- 来源：`DSH_RECORDED`（`DSH_SESSION_LOG`，`session.v4.jsonl.zstd`）
- 真实 Provider 请求次数：5（`events_with_usage = 5`，`attempts_without_usage = 0`）
- Token：input 15,005；output 2,180；total 47,905；cacheRead 30,720；reasoning 0
- 归一化：input 45,725（含 cache read）；output 2,180；cached 30,720
- Provider Request ID：`UNAVAILABLE`（DSH 会话日志不写 provider request id）
- 费用：`UNKNOWN`。免费额度无公开单价，本轮既未估算入账，也未结算。
- **未**将 `DSH_RECORDED` 升级为 `PROVIDER_REPORTED` 或 `SETTLED`。

### B. ModelGateway 路径（本轮为本地确定性 fixture）

- 3 次 `MODEL_INVOCATION`（PM / Planner / Reviewer），`PROVIDER_RESPONSE` + `REPORTED` usage（fixture 自报）。
- 预算 Reservation 3 个全部 `SETTLED`；Ledger 6 条。
- 该路径**不是**真实 ModelScope 调用，其结算费用不得记为 DSH Builder 的真实费用。
- 真实 ModelScope 经 ModelGateway 的独立能力（`PROVIDER_RESPONSE`、REPORTED usage、provider request id、Budget/Ledger Settlement）已在 Phase 4C-2 探针中验证；本阶段未把它与 DSH Builder 混算。

### 已知边界

- DSH Builder 直接访问 Provider，**绕过 ModelGateway**；本阶段不解决该架构问题，仅如实记录。

## H. 测试分层

- **L1**：受影响模块定向测试 108 项 PASS，另新增 6 项专项单测 PASS：
  - `tests/unit/free-provider.test.ts`（3）：overlay HTTPS/route/credential/retry/tool-disable、拒绝不安全配置、篡改不可生成 proof。
  - `tests/unit/pinned-project-check.test.ts`（3）：check id 准入、真实测试执行、测试文件篡改与缺失工作区拒绝。
- **L2**：一次真实 ModelScope 纵向 Canary：PASS（约 57 s 测试进程，51.6 s 运行）。
- **L3**：最终全量回归 `npm test`：**1104 / 1104 PASS**（保留原 1098 项 + 新增 6 项，concurrency 4）。
  - 说明：首次全量运行时 `five-edge planner->builder ack-lost` 出现一次 `TRANSPORT_UNKNOWN`（loopback 竞争类波动）；该文件单独重跑 35/35 PASS，随后全量重跑 1104/1104 PASS。
- 真实模型测试为独立 opt-in 入口，不进入默认 `npm test`。

## I. Migration 与 Hash 保护

- Migration 保持 `001`–`010`，未新增 `011`；`assertAcceptanceSchema` 仍要求 010。
- 预注册测试文件 `tests/math.test.ts` 的 SHA-256 固定为 `a3dfa39f9d3d4e6c5818346ea33a005c6ec0e758071bc06a7f556b24fa6a5363`，并编码在 `requiredChecks` 的 `math-test-v1-<hash>` 中：
  - 任何测试文件篡改 → 检查立即失败；
  - 检查只执行该固定文件，不接受 Agent 指定命令。
- 源码前后哈希可追踪（输入基线 → 采集输出，见 C 节）。
- Overlay patch 哈希被 Free Provider proof 与 Live Guard 绑定。
- Worktree 只提交声明路径：`src/math.ts`；`tests/math.test.ts`、`package.json`、`src/cli.ts`、`README.md` 均未变更。
- Fixture 仓库设置 `core.autocrlf=false` / `core.eol=lf`，保证 pinned 哈希与 checkout 字节一致。

## J. 尚未完成事项

1. DeepSeek 付费 Canary 未执行（本轮明确不调用付费 API）。
2. 多 Task 真实模型自主交付、Night Dev、多 DSH 进程并行未进入本阶段。
3. 真实模型的负向现场场景（拒绝修改、越权路径写入、测试失败、Session 异常关闭、Operation UNKNOWN、Session 关闭未确认、Collector 失败、Gate 拒绝、Project 验收不完整）本轮未逐一执行真实调用；这些失败语义由现有确定性测试覆盖（Agent Adapter、Gate、Repair、Integration、UNKNOWN 不重发）。真实负向运行保留后续阶段。
4. Project 级 formal acceptance 运行在既有 `FakeAcceptanceProofHost`/`FakeFormalAcceptance` 状态机上，信任标签为 `FREE_PROVIDER_TEST`；它不是新的生产级验证器，也没有变成生产信任。Task Gate 是原有真实 Gate。
5. DSH Builder 绕过 ModelGateway 的计费/请求 ID 缺口仍未解决。
6. Formal verifier fence 在验收证明有效期内保持 `HELD`（设计如此）；Writer Fence 已释放。
7. 临时 ModelScope Key 已暴露于对话，建议立即轮换/删除；本轮未将其写入任何文件。

## K. 下一阶段建议

1. 执行一次真实付费 DeepSeek Canary（需显式付费授权与外部账户硬限额），验证 `PAID_PROVIDER` + Billing Authorization + Provider Request ID 全链。
2. 让 DSH Builder 的真实 Usage 与 ModelGateway 账本建立受控对账（例如 DSH 侧 request/usage 导出 + 只读对账 Evidence），明确 `DSH_RECORDED → SETTLED` 的合法路径。
3. 用同一 mini 工程执行真实负向 Canary（拒绝写入、越权路径、测试失败、Session 中断），保留失败证据并验证 UNKNOWN 不重发。
4. 将单 Task formal 场景扩展到多 Task 真实交付，验证 Integration/Milestone/Project 验收在真实模型波动下的稳定性。
5. 为 free-tier 场景加入运行前额度/并发自检与运行后配额证据（不依赖“免费即无限”的推定）。

---

## 变更清单（本阶段代码）

- `src/domain/agents/live-execution.ts`：`FREE_PROVIDER_TEST` scope 与校验。
- `src/domain/agents/provider-admission.ts`：`FreeProviderProofSchema`。
- `src/application/agents/live-guard.ts`：free proof 绑定与状态输出。
- `src/application/roles/invocation.ts`：free 渠道准入。
- `src/application/runtime-host.ts`：free proof 接线。
- `src/application/delivery/formal-fake.ts`、`fake-host-proof.ts`：`FREE_PROVIDER_TEST` 信任标签、`integration-evidence-v1`、`math-source-v1` 固定检查。
- `src/application/delivery/git-integration.ts`：单 Task formal 项目的 `integration` gate 自动验收；`status()` 正确报告 ACCEPTED。
- `src/application/delivery/integration.ts`：固定检查使用干净测试环境。
- `src/application/autonomy/checks.ts`：`math-test-v1-<sha256>` 固定检查、`cleanTestEnv`。
- `src/application/autonomy/continuation.ts`：动态 check 支持。
- `src/application/agents/orchestrator.ts`：预批准源码输出可信采集（FILE_ARTIFACT/FILE_MANIFEST）。
- `src/application/workspace/worktrees.ts`：porcelain 状态路径解析修复（首行前导空格）。
- `src/ports/agent-adapter.ts`、`src/infrastructure/adapters/local-workspaces.ts`：`readExpectedArtifact`。
- `src/application/canary/free-provider.ts`：free overlay 写入/校验。
- `tests/fixtures/phase4c21-setup.ts`、`phase4c21-model-servers.ts`、`phase4c21-host-process.ts`。
- `tests/live/phase4c21-modelscope-task.test.ts`、`tests/live/phase4c21-local-smoke.test.ts`。
- `tests/unit/free-provider.test.ts`、`tests/unit/pinned-project-check.test.ts`。
- `tests/fixtures/phase3b3-setup.ts`：导出 setup-only adapter 供复用。
