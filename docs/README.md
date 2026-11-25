# AgentFlow Orchestrator — 文档索引

Phase 0 设计基线：2026-11-02（Asia/Shanghai）。Phase 0 条目描述设计目标；当前工程交付与已知限制以 [Phase 03A-0.1 验收报告](PHASE_03A_0_1_REPORT.md) 为准，不将 Fake 协议测试当作真实 DSH 运行验证。

## 工作区检查（Phase 0 历史记录）

- 工作目录：`D:\project\AgentFlow Orchestrator`。
- 开始时目录为空；`git status --short --branch` 和 `git rev-parse --show-toplevel` 均报告不是 Git 仓库。
- 当前目录及 `D:\project`、`D:\` 未发现适用的 AGENTS.md；未发现已有项目文档。
- 本阶段仅新增 Markdown；不初始化 Git、不安装依赖、不创建业务代码、脚手架或 LICENSE。

## 阅读顺序与交付

| 文档 | 解决的问题 |
| --- | --- |
| [PRODUCT_BRIEF](PRODUCT_BRIEF.md) | 产品定位、目标与范围 |
| [USER_JOURNEYS](USER_JOURNEYS.md) | 普通会话和 Night Dev 的完整旅程 |
| [ARCHITECTURE](ARCHITECTURE.md) | 模块边界、数据流、可靠性 |
| [DOMAIN_MODEL](DOMAIN_MODEL.md) | 领域实体、主键、约束 |
| [TASK_STATE_MACHINE](TASK_STATE_MACHINE.md) | 状态、完成证据和验收 |
| [EVENT_ENGINE](EVENT_ENGINE.md) | 事件目录、投递、幂等与重放 |
| [PLAN_VERSIONING](PLAN_VERSIONING.md) | 动态计划、审批、旧版本隔离 |
| [AGENT_ADAPTER_CONTRACT](AGENT_ADAPTER_CONTRACT.md) | 跨平台接口及能力降级 |
| [MODEL_GATEWAY_CONTRACT](MODEL_GATEWAY_CONTRACT.md) | 路由、真实调用、成本与预算 |
| [CONTEXT_MANAGEMENT](CONTEXT_MANAGEMENT.md) | 四层上下文和证据存储 |
| [INCIDENT_RECOVERY](INCIDENT_RECOVERY.md) | 通用恢复和 30 文件案例 |
| [SECURITY_AND_SAFETY](SECURITY_AND_SAFETY.md) | 权限、外传、隔离及授权 |
| [TECHNOLOGY_EVALUATION](TECHNOLOGY_EVALUATION.md) | 技术方案比较与选择条件 |
| [RESEARCH_SOURCES](RESEARCH_SOURCES.md) | 官方依据、版本与验证范围 |
| [ROADMAP](ROADMAP.md) | Phase 0–6 的任务与退出条件 |
| [PHASE_00_REPORT](PHASE_00_REPORT.md) | 最终汇报、覆盖检查和未决项 |
| [ADR 0001](DECISIONS/0001-independent-local-core.md) | 独立产品和本地模块化单体 |
| [ADR 0002](DECISIONS/0002-durable-events-and-fencing.md) | 持久化事件和执行代际 |
| [ADR 0003](DECISIONS/0003-runtime-and-integration.md) | 技术栈建议及接入验证门槛 |

术语与不变量以 DOMAIN_MODEL、TASK_STATE_MACHINE 为准；协议事实以 RESEARCH_SOURCES 标注的来源为准。配置阈值和接口均是 AgentFlow 设计，不是上游产品承诺。

## Phase 1A 工程增量

[实现/API 说明](PHASE_01A_IMPLEMENTATION.md)、[选型和范围 ADR 0004](DECISIONS/0004-phase-1a-boundaries-and-sqlite.md)、[验收报告](PHASE_01A_REPORT.md)。上文的“仅 Markdown”是 Phase 0 的历史范围，不限制已明确授权的 Phase 1A 工程实现。

## Phase 1B 工程增量

[实现与 CLI](PHASE_01B_IMPLEMENTATION.md)、[ADR 0005](DECISIONS/0005-durable-event-engine.md)、[验收报告](PHASE_01B_REPORT.md)、[性能实测](PERFORMANCE_01B.md)。历史阶段报告保持原样；当前能力以 2C 报告为准。

## Phase 1C 工程增量

1C 能力见 [1C 验收报告](PHASE_01C_REPORT.md)；前述“仅 Markdown”及未实现说明是对应阶段历史边界，当前以 2C 报告为准。

| 文档 | 内容 |
| --- | --- |
| [EXECUTION_ATTEMPTS](EXECUTION_ATTEMPTS.md) | Task/Attempt 分离、代际、隔离与重试 |
| [EXTERNAL_OPERATIONS](EXTERNAL_OPERATIONS.md) | 外部操作、UNKNOWN、核对和安全重试 |
| [EVIDENCE_MANAGEMENT](EVIDENCE_MANAGEMENT.md) | 来源、文件安全、完整性与隐私 |
| [EXECUTION_ACCEPTANCE_GATE](EXECUTION_ACCEPTANCE_GATE.md) | 批准契约、自动门槛、语义审核边界 |
| [BUDGET_GOVERNANCE](BUDGET_GOVERNANCE.md) | 多作用域、预留、整数账本、定价、未知费用 |
| [INCIDENT_CONTEXT_CONTRACT](INCIDENT_CONTEXT_CONTRACT.md) | 未来 PM 的有界诊断输入 |
| [FAKE_ADAPTER_TESTING](FAKE_ADAPTER_TESTING.md) | Fake 能力、30 文件场景、重现与 CLI |
| [ADR 0006](DECISIONS/0006-execution-evidence-budget.md) | 架构调整与历史兼容决策 |

## Phase 2A 工程增量

状态 PARTIAL；统一接口及协议/Fake 闭环已实现，官方缺口与真实运行边界明确保留。

| 文档 | 内容 |
| --- | --- |
| [AGENT_ADAPTER_IMPLEMENTATION](AGENT_ADAPTER_IMPLEMENTATION.md) | 统一端口、注册、Core 集成与 CLI |
| [AGENT_CAPABILITY_MODEL](AGENT_CAPABILITY_MODEL.md) | 能力状态、版本、来源和限制 |
| [DEEPSEEK_HARNESS_ADAPTER](DEEPSEEK_HARNESS_ADAPTER.md) | 固定官方源码研究、协议代码和能力缺口 |
| [AGENT_SESSION_LIFECYCLE](AGENT_SESSION_LIFECYCLE.md) | 创建、关闭、持久历史恢复与身份 |
| [AGENT_EVENT_NORMALIZATION](AGENT_EVENT_NORMALIZATION.md) | 原始证据、去重、顺序、断连恢复 |
| [CANCELLATION_AND_ISOLATION](CANCELLATION_AND_ISOLATION.md) | 取消确认、UNKNOWN、隔离和旧代际 |
| [FAKE_DSH_TESTING](FAKE_DSH_TESTING.md) | 独立 ACP Peer 场景、验证与重现 |
| [PHASE_02A_REPORT](PHASE_02A_REPORT.md) | 完整交付与验收结论 |
| [ADR 0007](DECISIONS/0007-agent-adapter-acp.md) | 协议选择与保守降级决策 |
# Phase 2B 文档

- [Provider 官方研究](MODEL_PROVIDER_RESEARCH.md)
- [Gateway 实现](MODEL_GATEWAY_IMPLEMENTATION.md)
- [Provider Adapters](MODEL_PROVIDER_ADAPTERS.md)
- [Registry 与路由](MODEL_ROUTING.md)
- [Usage 标准化](USAGE_NORMALIZATION.md)
- [定价与精度](PRICING_AND_COST_CALCULATION.md)
- [预算集成](MODEL_BUDGET_INTEGRATION.md)
- [DSH 计量路径](DSH_MODEL_METERING.md)
- [Metering Proxy](MODEL_GATEWAY_PROXY.md)
- [Fake Provider 测试](FAKE_PROVIDER_TESTING.md)
- [Phase 2B 验收报告](PHASE_02B_REPORT.md)
- [ADR 0008](DECISIONS/0008-model-gateway-metering.md)

# Phase 2C 文档

- [固定源码调用路径审计](DSH_MODEL_CALL_PATH_AUDIT.md)
- [协议选择与 SDK](DSH_PROTOCOL_COMPATIBILITY.md)
- [参数与多模态矩阵](DSH_PARAMETER_COMPATIBILITY.md)
- [计量覆盖](DSH_METERING_COVERAGE.md)
- [Operation 生命周期](MODEL_OPERATION_LIFECYCLE.md)
- [Provider 核对](PROVIDER_RECONCILIATION.md)
- [取消语义](MODEL_CANCELLATION.md)
- [追加费用修正](BUDGET_ADJUSTMENT.md)
- [配置预检与出口安全](DSH_METERING_SECURITY.md)
- [Fake SDK Runtime 验证](FAKE_DSH_RUNTIME_TESTING.md)
- [Phase2C 验收报告](PHASE_02C_REPORT.md)
- [ADR0009](DECISIONS/0009-dsh-chat-metering-lifecycle.md)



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

Phase 3B-1 acceptance work remains partial; see [the phase report](PHASE_3B_1_REPORT.md) and [acceptance gap closure](PHASE_3B_1_ACCEPTANCE_GAP_CLOSURE.md) for implemented checks and open host/acceptance boundaries.
