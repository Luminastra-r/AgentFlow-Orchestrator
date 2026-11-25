# Agent Adapter 实现

Phase 2A，2026-11-03。统一端口位于 `src/ports/agent-adapter.ts`；严格 schema 位于 `src/domain/agents/models.ts`。保留原 1C OperationAdapter：它负责一次外部副作用；AgentAdapter 负责持续 Session、prompt、事件和取消，两者通过 AgentOrchestrator 内部桥接器衔接。

## 接口

| 方法 | 语义 |
| --- | --- |
| initialize / describeCapabilities | 握手和逐项能力声明，版本/来源/限制明确 |
| createSession / getSession / getSessionStatus | 创建与查询会话；DSH 查询只返回本地观测 |
| resumeSession / closeSession | 恢复持久化对话、释放活动 scope；不自动重发任务 |
| submitTask | 提交关联 project/task/attempt/operation/plan/generation/key 的输入 |
| getTaskStatus / getTaskResult | 统一状态/结果；DSH 无独立远端查询时明确 UNKNOWN/本地来源 |
| streamTaskEvents | 订阅实时规范事件；返回解除订阅函数 |
| cancelTask | 取消请求与最终确认分离 |
| dispose | 关闭本地连接；不等于已确认外部任务停止 |

统一结果保留 externalSessionId、可空 externalTaskId、接收状态/时间、内容、artifact references、summary、可空 usage、完成时间、Evidence IDs 和不可获取原因。DSH 本地 dispatch UUID 是 AgentFlow 关联 ID，不冒充原生 task ID。Adapter 返回的原始 Evidence ID 由 Core 接收器分配，持久引用见 AgentDispatch.result.rawEvidenceIds / agent_event_receipts。

## 注册与配置

AgentRegistry 校验 contractVersion=1、逐项能力声明及 capability schema version 1；初始化失败不注册。Profile 严格保存 agentId/name、adapterType、runtimeProfile、defaultModel、agentPreset、requiredCapabilities、permissionScope、concurrencyLimit、timeoutPolicy、enabled。未知/不支持的必需能力拒绝配置。

配置只保存模型/运行配置标识，没有 API Key 字段，额外字段被拒绝。Profile 当前不可变，模型配置是每 Session 的明确选择；runtimeProfile 是受信部署标识，不是已证明 DSH 加载了同名 preset。DSH 没有标准 preset selector，因此非空 agentPreset 明确拒绝。

## 分层与事务

Migration 004 增加五张 Agent 表，不复制业务 Task 状态机。Session 管理连接与持久化历史身份；dispatch 仅记录传输绑定/结果；取消与事件是可追溯控制事实。

SqliteAgentStore 扩展 ExecutionTransaction，通过既有 UnitOfWork 共享一个事务；派发、query、cancel、close 走事务外 Adapter。业务 Task/Attempt 仍由原服务和 Gate 修改，Adapter 不直接访问数据库。

原始脱敏 Evidence + 归一事件 receipt + Outbox 一起提交。原 EventEngine 消费 `agent.normalized`，同 Inbox 事务写 `agent.observation_ready`；AgentWorker 在事务外调度原证据采集/Gate。协调器的本地同步业务提交仍使用数据库原子事务，进程中断后可以重入。

AgentWorker 复用 EventWorker、WakeSignal、Recovery，不实现另一套任务调度器。Session close 观测提交也发事件，确保完成门槛不必等待恢复扫描。只处理已有外部事实，不自动生成付费重试或新的 Agent 工作。

## 装配入口

参考 `tests/fixtures/agent-helpers.ts` 和自动 Worker 集成测试。宿主依次装配数据库/四项 1C 服务、AgentStore/Registry、WorkspaceAccess/IsolationAuthority、Adapter、Profile、AgentOrchestrator、EventEngine 与 AgentWorker。必须注册 agentObservationConsumer；原 taskDependencyReadiness 继续处理依赖就绪。

本阶段 CLI 只增加 `agent-profiles`、`agent-sessions [projectId]`、`agent-dispatches [attemptId]`、`agent-cancellations [dispatchId]`、`agent-events [dispatchId]`。命令不会启动 DSH，普通 CLI Worker 只处理事件控制面；完整执行宿主需显式装配 AgentWorker。没有安装、自动发现或启用真实运行环境的命令。

边界及取舍见 [ADR 0007](DECISIONS/0007-agent-adapter-acp.md)。
