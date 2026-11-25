# Phase 0–6 路线

分阶段按退出条件推进，不预设无人值守功能已可用。各阶段交付包含说明、验证记录和已知限制；不以“命令能启动”作为完成标准。

## Phase 0 — 产品与架构（已交付）

交付当前文档集：产品/模式、领域实体、任务状态、可靠事件、动态计划、Adapter/Gateway、上下文、恢复、安全、技术比较、官方研究和 ADR。

退出条件：任务/事件/版本语义一致；真实证据与完成分离；未知能力明确；30 文件案例可按通用机制解释；所有变化仅 Markdown。维护者审阅技术与产品未决项后进入 Phase 1。

## Phase 1 — 确定性核心和本地可靠性

建议具体任务顺序：

1. 通过小型可丢弃 spike 比较 TS/Python 的 Windows/Linux 子进程、SQLite 驱动/备份与分发；记录版本、结果并锁定 ADR 0003。不得先引入完整分布式架构。
2. 实现语言中立 schema：Run、PlanVersion、Task、Attempt、Event、Operation、Approval、Evidence manifest、BudgetAccount；明确迁移版本和运行时校验。
3. 实现 Task 状态转换/CAS、DAG 校验/就绪、里程碑 gate 与完成证据守卫。
4. 实现 SQLite 存储、同事务 Outbox、Inbox/consumer receipt、operation intent、持久化定时器、租约/fence、启动 reconcile。
5. 实现最小 Evidence Store 与受信检查 runner，成果快照绑定和 hash 校验。
6. 实现 BudgetManager 的多作用域并发预留/结算/UNKNOWN 处理，不依赖真实付费 API。
7. 实现仅供测试的 fake Adapter/fake model transport，模拟接受、重复、乱序、断连、取消、迟到和费用未知；不冒充 Harness 集成。
8. 实现最小本地命令入口：创建/校验/批准/启动/暂停/取消/恢复/导出报告。普通会话不得隐式创建 Run。

退出条件：无付费调用也能跑完 fake DAG；内部依赖触发 p95 <1 秒的测试条件明确；重复事件只产生一个有效 attempt；在事务、派发、回执与切换窗口崩溃后可恢复；UNKNOWN 不盲重发；预算并发不越限；旧 fence 的完成事件被拒；证据损坏不能完成任务。使用固定 seed/故障注入记录，而不是只测 happy path。

## Phase 2 — DeepSeek Harness 首个 Adapter + Model Gateway

锁定真实发行包/runtime/profile/协议版本，完成标准 ACP 与官方 SDK 的小范围比较。验证所需外部计量/出口、精确模型选择、审批、Windows 隔离目录、断线、取消树、resume 的真实级别、日志/成果获取。实现至少一个可替换的供应商驱动及配置模型目录，不在 Core 写死厂商。

退出条件：真实临时项目有可核对供应商调用和产物；能力矩阵升级为实测结果；子 Agent/摘要/重试不绕过预算；不支持的能力能明确拒绝/降级；敏感数据不进入日志。用用户批准的小额测试预算，不默认消耗无限 API 额度。

若硬预算/计量门槛不满足，最多提供显式手动受控模式，不能放行 Night Dev。

## Phase 3 — Night Dev 产品闭环

实现四角色、计划批准、独立 Reviewer、上下文 Bundle、任务及里程碑验收、早晨本地报告；补齐计划变更的原子激活和映射。外部工具和模型目的地由权限入口统一管理。

退出条件：一个真实研发目标从批准到交付闭环；Agent 自报不能直接完成任务；普通会话/后台 Run 的 home、checkout、预算、上下文隔离；用户暂停/截止/缺审批能正确停机。

## Phase 4 — 异常恢复与长期运行强化

实现 Incident 全流程、PM 有界诊断、Planner 升级、canary、分片 checkpoint、兼容复用、预算核对和全量恢复演练。将 30/160/759 案例构造成可重复故障场景，同时覆盖非模型任务和观测缺失，避免单案例规则。

退出条件：在配置的首次效果期限发现交接未启动；可证明修复后真实调用；不重复成功分片；旧版本/晚到数据不污染；跨多个重启/断连周期的报告可审计；未知费用不会自动释放。

## Phase 5 — 跨 Agent 扩展和贡献者体验

发布 Adapter contract、manifest schema、能力协商与 conformance 测试、开发文档；按用户需求选择 Codex/OpenCode/TRAE/WorkBuddy 中可合法稳定接入的对象逐个实现，不承诺全部同等能力。增加至少第二种独立平台和第二个模型供应商配置，证明核心没有 Harness 耦合。

退出条件：相同核心测试通过多个 Adapter；替换不改 Task/Event/Plan 核心语义；能力缺失和观测缺口在配置/报告中可见；第三方能按文档实现最小 Adapter。

## Phase 6 — 开源发布与稳定运行

维护者决定许可证后增加 LICENSE/NOTICE（如适用）、贡献指南、安全披露、版本兼容政策、安装/备份/升级说明、跨平台 CI 和依赖清单。默认本地数据、脱敏、急停、权限和恢复验证作为发布门槛。

退出条件：干净环境可安装并按示例复现闭环；维护者完成许可/依赖检查；已知限制与能力矩阵公开；迁移/恢复演练通过。是否引入 PostgreSQL/多机服务由实测需求单独决策，不是为了路线图完整而扩张。

## 依赖关系

Phase 1 的状态/可靠性基础先于真实自治；Phase 2 的计量/取消/隔离先于 Phase 3 夜间放行；Phase 4 强化长期恢复后再扩大平台范围。UI 可以后续演进，不影响本阶段定义的用户旅程和机器契约。

## Phase 1 拆分执行

根据 Phase 1A 明确范围，先交付工程、领域、DAG、版本与事务事件存储；Phase 1B 再做 Outbox Worker/消费者、Inbox/回执、定时器、有限重试与恢复调度。原 Phase 1 中预算分配、Evidence Store、fake Adapter 等其余任务也需后续明确阶段，不包含在 1A 的 PASS 内。真实平台依旧留在 Phase 2。

Phase 1B 已交付上述事件调度基础，证据见 [1B 报告](PHASE_01B_REPORT.md)。Phase 1C 已交付独立 TaskAttempt/Operation、UNKNOWN 核对、执行契约与文件证据门槛、多作用域预算预留/账本、Incident JSON/Markdown 和 30 文件 A–E 的 Fake 测试，见 [1C 报告](PHASE_01C_REPORT.md)。真实平台接入仍需独立验证。

Phase 2 具体顺序：先验证 DeepSeek Harness 的真实协议/发行版本与取消隔离能力；实现统一端口的单一受控 Adapter；把真实 Provider 接收凭证、Usage/查询能力、价格配置与预算预留接通；验证 SDK/子 Agent 不绕过计费控制；补齐受信文件/测试采集、跨平台目录权限与断连恢复。真实 API 测试需另行批准有限预算。Project Manager/Planner/Builder/Reviewer 与 Web/MCP 不因 1C 通过而提前实现。

## Phase 2 分步实施状态

2A 已交付统一 Agent Adapter、Profile/能力、Session、真实 ACP 协议客户端、事件归一、取消/隔离与 Fake Peer 故障测试。状态 PARTIAL：原生 task query、幂等 prompt、计费 Usage、preset 和事件 replay 存在官方缺口；真实 DSH 安装运行不在 2A 授权范围。详见 [2A 报告](PHASE_02A_REPORT.md)。

2B 建议实现独立 Model Gateway 的配置路由、供应商端口、请求生命周期、计费桶与缓存映射、Token/成本可信来源及统一预算归属；先以 Fake Provider 验证正常/超时/未知/并发/重试，避免 Agent 总预算与其模型子调用重复记账。不要把 Agent Session 与直接模型 API 混为一谈，也不要提前实现四角色智能 Agent。

真实 DSH 安装、版本/运行 Profile、进程树/权限/出口和小额真实模型核对留到后续统一集成阶段，并需明确授权。2A 的 Fake 通过不能放行真实 Night Dev。
# Phase 2B 更新（2026-11-03）

已完成独立 Model Gateway、三类 HTTP Provider、角色路由、Provider Usage、整数定价快照及原 Budget Ledger 集成。Fake HTTP/SQLite/子进程验收通过；真实调用未进行。提供本地 Chat Completions 计量代理，DSH 内置 Messages 路径、多模态与所有辅助调用出口覆盖尚未通过，因此阶段总体 PARTIAL。详见 [验收报告](PHASE_02B_REPORT.md)。

进入 Phase 3A 前先补齐 DSH 实际需要的协议/参数兼容测试、Provider 侧自动重试约束、凭证部署与出口隔离。真实安装/小额模型 smoke 必须另获授权；本阶段不实现 PM/Planner/Builder/Reviewer Agent 或完整夜间工作流。

# Phase 2C 更新（2026-11-03）

已沿 RouteA 补充真实源码版本的 patched pi-ai SDK 测试、Chat 参数/图片兼容、调用中间节点、费用核对/追加修正及清单式只读预检。继续复用现有 Gateway/Operation/Budget，无第二套计费链。总体 PARTIAL：外部子 Agent/任意插件及完整真实部署出口仍未覆盖，OS网络隔离未实施。

Phase3A前应优先闭合原生配置层解析、插件与子进程出口清单、真实受限身份网络验证和部署依赖安全审查；真实DSH安装/模型调用需要另行授权。当前不开发四角色Agent、动态拆解或夜间无人值守流程。见 [Phase2C报告](PHASE_02C_REPORT.md)。


2C 复核补充：非流式 reasoning 回放、跨流式帧的 HTTP Request ID 保留，以及角色共享凭证歧义拒绝已加入回归；完整 DSH 与 OS 出口验收仍是进入真实部署的前置条件。


## Phase 03A-0 — Runtime Security (PARTIAL)

Scoped JSON/JSONC/YAML discovery, component/egress declarations, durable assessments and exceptions, SQLite admission gates, event-driven pause, drift fingerprints and Windows/Linux policy previews are implemented. Native Cordis patch composition, exhaustive process/socket discovery and OS isolation remain unverified. No real DSH, model API or firewall change was performed.

- [RUNTIME_INVENTORY](RUNTIME_INVENTORY.md)
- [PLUGIN_AND_PROCESS_REGISTRY](PLUGIN_AND_PROCESS_REGISTRY.md)
- [EGRESS_INVENTORY](EGRESS_INVENTORY.md)
- [RUNTIME_SECURITY_ASSESSMENT](RUNTIME_SECURITY_ASSESSMENT.md)
- [SECURITY_GATE](SECURITY_GATE.md)
- [PROXY_FAIL_CLOSED](PROXY_FAIL_CLOSED.md)
- [CONFIGURATION_DRIFT](CONFIGURATION_DRIFT.md)
- [OS_EGRESS_POLICY](OS_EGRESS_POLICY.md)
- [SECURITY_EXCEPTION_POLICY](SECURITY_EXCEPTION_POLICY.md)
- [FAKE_RUNTIME_SECURITY_TESTING](FAKE_RUNTIME_SECURITY_TESTING.md)
- [PHASE_03A_0_REPORT](PHASE_03A_0_REPORT.md)
- [ADR 0010](DECISIONS/0010-runtime-security-gate.md)

Phase 3A-1 may reuse the existing registries, role routing, gate, Budget, Evidence and EventEngine, but real unattended operation is not released by this partial gate. Close the unresolved native-inventory and monitor gaps before claiming readiness.


## Phase 03A-0.1 — Runtime Discovery & Monitoring Hardening（PARTIAL）

新增固定源码静态配置兼容层、包/进程发现、Timer健康Worker、持续Hash对账、UNATTENDED Contract、发送前一次性Permit及统一Dry-run。未验证的动态/原生解析保持UNKNOWN，OS隔离仍NOT_VERIFIED。

- [CORDIS_CONFIGURATION_RESOLVER](CORDIS_CONFIGURATION_RESOLVER.md)
- [EFFECTIVE_RUNTIME_CONFIGURATION](EFFECTIVE_RUNTIME_CONFIGURATION.md)
- [BUNDLE_AND_PLUGIN_DISCOVERY](BUNDLE_AND_PLUGIN_DISCOVERY.md)
- [EXTERNAL_PROCESS_DISCOVERY](EXTERNAL_PROCESS_DISCOVERY.md)
- [PROCESS_TREE_MANAGEMENT](PROCESS_TREE_MANAGEMENT.md)
- [RUNTIME_HEALTH_MONITORING](RUNTIME_HEALTH_MONITORING.md)
- [CONFIGURATION_DRIFT_MONITORING](CONFIGURATION_DRIFT_MONITORING.md)
- [UNATTENDED_RUNTIME_CONTRACT](UNATTENDED_RUNTIME_CONTRACT.md)
- [SECURITY_EXECUTION_PERMIT](SECURITY_EXECUTION_PERMIT.md)
- [DRY_RUN_AND_AUDIT](DRY_RUN_AND_AUDIT.md)
- [FAKE_RUNTIME_HARDENING_TESTS](FAKE_RUNTIME_HARDENING_TESTS.md)
- [PHASE_03A_0_1_REPORT](PHASE_03A_0_1_REPORT.md)
- [ADR0011](DECISIONS/0011-runtime-hardening.md)


## Phase 03A-0.2 — Runtime Completeness & Host Assembly (PARTIAL)

Source-pinned configuration/package resolution, Schema and nine capability types, composeRuntimeHost and live Host proof now join the existing security chain. All six required reports must be VERIFIED. Fake Host uses local HTTP only. Arbitrary plugin config semantics, dynamic configuration, full Agent/Context assembly and real deployment remain unverified.

- [PHASE_03A_0_2_INTERFACE_CONTRACT](PHASE_03A_0_2_INTERFACE_CONTRACT.md)
- [CONFIGURATION_AND_PACKAGE_RESOLUTION](CONFIGURATION_AND_PACKAGE_RESOLUTION.md)
- [PLUGIN_CAPABILITY_AND_PERMISSION_VALIDATION](PLUGIN_CAPABILITY_AND_PERMISSION_VALIDATION.md)
- [HOST_ASSEMBLY_AND_LIFECYCLE](HOST_ASSEMBLY_AND_LIFECYCLE.md)
- [HOST_ASSEMBLY_VERIFICATION](HOST_ASSEMBLY_VERIFICATION.md)
- [FAKE_HOST_HARNESS](FAKE_HOST_HARNESS.md)
- [RUNTIME_HOST_CLI](RUNTIME_HOST_CLI.md)
- [PHASE_03A_0_2_MULTI_AGENT_INTEGRATION](PHASE_03A_0_2_MULTI_AGENT_INTEGRATION.md)
- [PHASE_03A_0_2_SECURITY_AUDIT](PHASE_03A_0_2_SECURITY_AUDIT.md)
- [PHASE_03A_0_2_REPORT](PHASE_03A_0_2_REPORT.md)
- [ADR0012](DECISIONS/0012-runtime-completeness-host-proof.md)

Phase3A-1 can develop Role Contract and Context architecture in this bounded application scope, reusing existing registries, routing, Gate, Permit, Budget, Evidence and EventEngine. Real unattended operation awaits Phase4 deployment safety verification. Multi-project shared Workers and arbitrary plugin configuration mappings need separate design.


## Phase 03A-1A — Agent Roles and Context

Four versioned engineering roles, scoped permission and model authorization, provenance-bound context packages, explicit context budgets and five validated handoff contracts use the original registries, Gate, Budget and Evidence. Migration009 adds immutable contract/reference manifests. No automatic dispatch, real LLM or DSH connection. See the report for exact verification and deployment limits.

- [PHASE_03A_1A_INTERFACE_CONTRACT](PHASE_03A_1A_INTERFACE_CONTRACT.md)
- [AGENT_ROLE_SYSTEM](AGENT_ROLE_SYSTEM.md)
- [ROLE_PERMISSION_MODEL](ROLE_PERMISSION_MODEL.md)
- [ROLE_MODEL_ROUTING](ROLE_MODEL_ROUTING.md)
- [CONTEXT_ARCHITECTURE](CONTEXT_ARCHITECTURE.md)
- [CONTEXT_SOURCE_AND_PROVENANCE](CONTEXT_SOURCE_AND_PROVENANCE.md)
- [CONTEXT_ASSEMBLY](CONTEXT_ASSEMBLY.md)
- [CONTEXT_BUDGET_AND_INCREMENTAL_LOADING](CONTEXT_BUDGET_AND_INCREMENTAL_LOADING.md)
- [CONTEXT_VERSION_ISOLATION](CONTEXT_VERSION_ISOLATION.md)
- [AGENT_HANDOFF_CONTRACT](AGENT_HANDOFF_CONTRACT.md)
- [PHASE_03A_1A_MULTI_AGENT_INTEGRATION](PHASE_03A_1A_MULTI_AGENT_INTEGRATION.md)
- [PHASE_03A_1A_REPORT](PHASE_03A_1A_REPORT.md)
- [PHASE_03A_1A_SECURITY_REVIEW](PHASE_03A_1A_SECURITY_REVIEW.md)
- [ADR0013](DECISIONS/0013-agent-role-context-contracts.md)

Phase3A-1B: Role Invocation, current Context delivery, reliable Handoff ACK/UNKNOWN recovery and real Adapter/Gateway integration. Phase3B later adds AI coordination and dynamic planning. Full AGENT_EXECUTION and real deployment require separate safety proof.


## Phase 03A-1B — Reliable Role Invocation (PARTIAL)

Actual Application services invoke local Fake HTTP/ACP transports, preserve UNKNOWN and collect Evidence through the original Gate. Full same-task cross-role execution and all required fault scenarios remain incomplete. No real DSH/LLM, autonomous next-task execution, Project acceptance or Night Dev is delivered.

- [PHASE_03A_1B_INTERFACE_CONTRACT](PHASE_03A_1B_INTERFACE_CONTRACT.md)
- [PHASE_03A_1B_DOMAIN_REUSE](PHASE_03A_1B_DOMAIN_REUSE.md)
- [ROLE_INVOCATION_EXECUTION](ROLE_INVOCATION_EXECUTION.md)
- [CONTEXT_DELIVERY_PROTOCOL](CONTEXT_DELIVERY_PROTOCOL.md)
- [RELIABLE_HANDOFF_DELIVERY](RELIABLE_HANDOFF_DELIVERY.md)
- [AGENT_SESSION_RECOVERY](AGENT_SESSION_RECOVERY.md)
- [ROLE_EXECUTION_EVIDENCE](ROLE_EXECUTION_EVIDENCE.md)
- [ROLE_EXECUTION_EVENT_FLOW](ROLE_EXECUTION_EVENT_FLOW.md)
- [SUPERAGENT_REUSE_AUDIT](SUPERAGENT_REUSE_AUDIT.md)
- [GOAL_DRIVEN_ARCHITECTURE_ROADMAP](GOAL_DRIVEN_ARCHITECTURE_ROADMAP.md)
- [PHASE_03A_1B_MULTI_AGENT_INTEGRATION](PHASE_03A_1B_MULTI_AGENT_INTEGRATION.md)
- [PHASE_03A_1B_REPORT](PHASE_03A_1B_REPORT.md)
- [PHASE_03A_1B_SECURITY_REVIEW](PHASE_03A_1B_SECURITY_REVIEW.md)


## Phase03A-1B.1 — Reliable Cross-Role Execution Closure

ATOMIC_V1 adds operation-scoped role authority and budget attribution, atomic prepared dispatch/recovery, five actual Handoff edges and one bounded repair through the original Task Gate. Scope remains local Fake HTTP/ACP. See the final report for verification; no real DSH/LLM, business Task selection, project acceptance or Night Dev is delivered.

- [PHASE_03A_1B_1_DOMAIN_GAP_ANALYSIS](PHASE_03A_1B_1_DOMAIN_GAP_ANALYSIS.md)
- [CROSS_ROLE_INVOCATION_AUTHORIZATION](CROSS_ROLE_INVOCATION_AUTHORIZATION.md)
- [HANDOFF_FIVE_EDGE_EXECUTION](HANDOFF_FIVE_EDGE_EXECUTION.md)
- [HANDOFF_DISPATCH_RECOVERY](HANDOFF_DISPATCH_RECOVERY.md)
- [CROSS_ROLE_BUDGET_ATTRIBUTION](CROSS_ROLE_BUDGET_ATTRIBUTION.md)
- [ROLE_CONTEXT_SESSION_ISOLATION](ROLE_CONTEXT_SESSION_ISOLATION.md)
- [CROSS_ROLE_EVIDENCE_ACCEPTANCE](CROSS_ROLE_EVIDENCE_ACCEPTANCE.md)
- [PHASE_03A_1B_1_FAILURE_MATRIX](PHASE_03A_1B_1_FAILURE_MATRIX.md)
- [PHASE_03A_1B_1_MULTI_AGENT_REPORT](PHASE_03A_1B_1_MULTI_AGENT_REPORT.md)
- [PHASE_03A_1B_1_REPORT](PHASE_03A_1B_1_REPORT.md)
- [PHASE_03A_1B_1_SECURITY_REVIEW](PHASE_03A_1B_1_SECURITY_REVIEW.md)

Phase 3B-1 acceptance closure remains **PARTIAL**: a same-database workspace fence and plan-bound evidence/point-in-time snapshot checks have been added, but formal positive layered acceptance and a complete Fake Project delivery chain are not yet implemented. See [acceptance gap closure](PHASE_3B_1_ACCEPTANCE_GAP_CLOSURE.md) and [phase report](PHASE_3B_1_REPORT.md). Phase 3B-2 autonomous dispatch remains deferred.

## Phase 3B-4 — Cost-Aware Cross-Window Autonomous Execution (Controlled Fake Scope)

Status: implemented and verified for the controlled Fake scope. A trusted,
versioned Price Window Policy is imported by the Host; the existing
PricingSnapshot, Model Gateway, Budget and Ledger remain the only cost path.
READY Tasks follow an approved IMMEDIATE / DISCOUNT_PREFERRED /
DISCOUNT_REQUIRED policy, are deferred with no side effects, wake through the
existing EventEngine Timer, and continue in a separate process. The Night Dev
report derives Cost per Accepted Deliverable, rework cost, acceptance and
recovery rates from durable facts. Real DSH, real provider bills, production OS
isolation and Night Dev deployment are **not** verified.

- [Price window design](PHASE_3B_4_PRICE_WINDOWS.md)
- [E2E scenarios](PHASE_3B_4_E2E.md)
- [Phase report](PHASE_3B_4_REPORT.md)
- [ADR 0020](DECISIONS/0020-cost-aware-price-windows.md)

## Phase 4D — Real Night Dev & Long-Running Autonomous Delivery (Controlled Trial)

Status: **PARTIAL**. A real-time Night Host ran in an isolated Windows user
sandbox inside an approved 22:00–07:00 window, with durable pause/resume/stop,
single-instance lock and restart recovery. Real Qwen completed and integrated
Milestone 1 (`quant_core` canonical risk metrics) through the original Gate.
Milestone 2 (`reporting.py` metrics snapshot) was blocked by a real model
large-file limit after eight Attempts, four real `max_tokens` continuations,
32k→64k context and bounded edit anchors; the Project did not reach formal
technical acceptance. Unknown provider/agent operations were retained without
resend; one writer fence and one session still require the next recovery or
human reconciliation. No production OS/network isolation, billing
reconciliation, identity authentication or discount-savings claim is made.

- [Runtime and isolation](PHASE_4D_RUNTIME.md)
- [Real night run](PHASE_4D_NIGHT_RUN.md)
- [Final report](PHASE_4D_REPORT.md)

## Phase 4E — Large-File Editing, Execution Recovery & Project Acceptance Closure

Status: **PASS**. Recovered the Phase 4D leftovers without replaying UNKNOWN
prompts or discarding artifacts, enabled the native DSH `apply_patch` tool with
update-only path admission and a read-before-mutation policy, and fixed the
replan invocation deadline to the current context package. Real Qwen patched the
~35 KB `reporting.py` locally (44 insertions / 5 deletions). The patch survived a
900-second prompt timeout, a new Attempt attached the settled Worktree and
delivered it: M2 Task Gate ACCEPTED, pinned Python test passed, M1/M2/Integration
milestones formally ACCEPTED, Integration head `6b7bd5c`, Project
`READY_FOR_HUMAN_ACCEPTANCE`. Final regression: 1152/1152. No production OS,
identity, billing-reconciliation or discount-savings claim is made.

- [Final report](PHASE_4E_REPORT.md)

