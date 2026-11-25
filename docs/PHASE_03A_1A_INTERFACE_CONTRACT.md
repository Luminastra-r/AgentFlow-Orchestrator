# Phase 03A-1A Interface Contract

2026-11-05。开发前838/838、build、typecheck基线通过。无Git仓库，不初始化Git；使用独立文件所有权。A/B/C完成只读调查，D接续独立只读审查。公共契约先冻结，再开展功能实现。

公共严格Schema及类型唯一来源为src/domain/role-context.ts，由主Agent维护。新增009仅保存不可变角色版本、上下文来源引用、实际Package快照与验证后的Handoff契约；接入既有ExecutionStore/Kernel事务和receipt，不另建Registry、预算或事件系统。普通meta沿用id/rowVersion/createdAt/updatedAt，context_id/package_id/handoff_id必须等于id。001–008字节不变。

## Role服务

现有AgentRegistry增加registerRoleContract(config,key)、roleContract(id)、roleContractVersions(role_id,project_id)；RoleContract版本保存在role_contract_versions。MODEL_GATEWAY不要求伪造AgentProfile；AGENT_ADAPTER必须绑定现有AgentProfile及实际Capability。Role版本和Backend/Model映射分离，固定角色权限上限只能缩小。角色配置是受信本地管理操作，不能向不可信Agent暴露注册接口。

RolePermissionService(registry,modelRegistry,security)提供contract(id)、check/require({role_contract_id,action,scope,tool?,path?})和route/authorizeModel等纯授权API。RoleScope包含project_id/plan_version_id/task_id/attempt_id/execution_generation/workspace_alias；不得由请求提供权限根或工具授权。权限从持久化RoleContract和真实Project/Plan/Task/Attempt/head派生，叠加原Security Gate。后续实际执行仍必须经原Gateway/Adapter/Gate/Permit/Budget，本阶段授权预检不是执行许可证。

## Context来源服务

ContextSourceService(kernel,evidence)复用原记录和Evidence，不复制数据库正文。register(config,key)只允许普通来源/现有记录引用；受信本地管理面通过显式publishApproved(config,key)记录批准需求/架构和安全约束，普通Agent不能自报USER_APPROVED。作者原文仅在不存在既有事实源时保存；现有记录authored_content必须null。

API：assertCurrent(scope)验证实际活动批准Plan/Task及当前Attempt/head；list(scope)只返回该作用域元数据；resolve(id,scope,{historical?})返回{reference,content,valid,reasons,historical}，所有正文均DATA_ONLY；历史模式只能审计。来源Hash绑定实际脱敏内容及版本，Evidence信任来自原evidenceSource，文件完整性/归属/撤销/到期仍实时检查。来源冲突不得用摘要覆盖原始要求。

ContextSourceService可公开readonly kernel供同模块事务保存Package/Handoff；它们仍调用统一ExecutionKernel.command/ExecutionStore，不另建数据库连接。B提供getPackage(id,scope,{historical?})、savePackage(package,key)或与C协调等价API，Hash算法在同一Runtime.hash上统一，Package hash排除id/time/hash自身但包含scope、角色指令引用、全部实际内容、预算及delta。

## Assembly与Handoff

ContextAssembler(sources,permissions)提供assemble({role_contract_id,scope,token_budget,required_context_ids,optional_context_ids,required_evidence_ids?,previous_package_id?},key)和validateCurrent(package_id,scope)。RoleContextPackage使用冻结Schema，记录必需来源、遗漏及原因、全量Token上界、增量复用。四角色固定最小需求不能由输入削弱：批准需求、计划/任务约束、安全限制必需；PM必须有执行事实；Reviewer必须能追溯真实证据，不能只有Builder摘要。必要内容装不下返回CONTEXT_INCOMPLETE，执行校验拒绝。指令引用只指向受信RoleContract；README/源码/日志/外部文本从不变成system指令。

无可靠Tokenizer，使用UTF8_BYTES_UPPER_BOUND（包含指令与结构开销）；不是Usage。复用内容仍计完整本轮预算。previous Package必须相同project/role/version/task/plan/generation和权限范围；不兼容历史只能作为审计，不能缓存跨权限内容。

AgentHandoffContract仅有五类边PM→Planner、Planner→Builder、Builder→Reviewer、Reviewer→PM、PM→Builder。HandoffService(sources,assembler,permissions)提供validate/register(input,key)及get审计方法；通过当前来源/目标Role版本权限、目标Package、精确scope、必需Artifacts/Evidence、真实Budget账户和deadline检查后只保存VALIDATED契约。id和idempotency_key重放同内容返回原记录，不同内容拒绝。不得实际调用模型或派发Session，不新增Plan状态机。

## 文件所有权和集成

- 主Agent：公共Schema、009/实体注册、Composition Root、公共导出/CLI、30文件综合与Migration/Host集成测试、ADR和最终报告/索引。
- A：application/agents/registry.ts、application/roles/role-service.ts、Role测试与AGENT_ROLE_SYSTEM/ROLE_PERMISSION_MODEL/ROLE_MODEL_ROUTING。
- B：application/context/sources.ts、来源测试与CONTEXT_ARCHITECTURE/CONTEXT_SOURCE_AND_PROVENANCE/CONTEXT_VERSION_ISOLATION。
- C：application/context/assembler.ts、handoff.ts、Assembly/Handoff测试与CONTEXT_ASSEMBLY/CONTEXT_BUDGET_AND_INCREMENTAL_LOADING/AGENT_HANDOFF_CONTRACT。
- D：只读审查，独立报告；不修改功能代码。

主Agent将新服务装配到composeRuntimeHost，MODEL_ONLY兼容；Context对象不自动补齐AGENT_EXECUTION其余缺口，不以TEST_ONLY流程获得正式部署权限。所有838原测试名称和断言保留，若新增009使固定升级目标测试不合适，只调整其显式迁移目标以保留原断言，不降低测试。
