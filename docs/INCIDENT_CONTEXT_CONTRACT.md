# Incident Context Contract

只为后续 Project Manager 提供结构化诊断输入，不实现 Agent，也不自动修改计划。

`IncidentContext` 使用严格 TypeScript/Zod schema，持久化于 append-only incident_contexts：

| 字段 | 内容 |
| --- | --- |
| id / projectId / planVersionId / taskId / attemptId / operationId | incident 身份与作用域；operationId 可空 |
| expectedOperations / actualOperations | 契约期望与可信成功操作数量 |
| missingEvidence / failedEvidence | 缺失类型与失败 Evidence IDs |
| unknownOperations | 未知、待处理操作 IDs，包括人工核对 |
| budgetStatus | 相关预留身份、状态、金额、可空实际费用 |
| agentSelfReport | 不可信自报 Evidence IDs |
| observedExecutionFacts | 系统/运行时/Provider/人工 Evidence IDs |
| relevantEventIds | 当前 Attempt 关联事件和本次 Task 状态上下文 |
| relevantErrorRecords | Gate 发现的问题，来自可追踪的门槛评估 |
| recoveryOptions | 查询、保留预算、人工处理、隔离后新 Attempt 等建议 |

保留 createdAt/updatedAt/rowVersion 供快照审计。期望来自 PlanVersion 的不可变契约；成功数来自 Operation 与匹配可信 Evidence；文件失败可回查 Evidence；错误可通过同事务 execution.rejected 事件定位 GateResult。费用只包含该 Attempt 的相关预留。不同 Attempt 的 execution 事件不混入，其他 Task/整个项目历史不打包。

自报与观测事实分字段，不能在摘要中合并为“已经执行”。未知 actualCost 保持 null。恢复建议不具有执行或审批权限。

`gate.incidents(attemptId?)` 返回 JSON 对象；`gate.markdown(incidentId)` 输出可读说明。CLI `incident` / `incident-export` 支持完整 JSON 快照或 Markdown。Markdown 聚焦任务、期望/实际操作、发现、证据及恢复建议，完整机器字段以 JSON 为准。

导出文件使用 `wx`，拒绝无意覆盖已有报告；导出不会改 Task/Plan。默认只保存元数据和引用，不嵌入原始模型 Prompt/API Key。未来 PM 需要更多内容时，应按这些引用受控读取具体 Evidence，而非加载整个项目。
