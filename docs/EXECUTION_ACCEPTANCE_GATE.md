# 基于执行契约的完成门槛

TaskSpec 可选 executionContract 与批准 PlanVersion 一起不可变；Attempt 记录 contractHash。新 1C Attempt 必须有契约。兼容旧 JSON 不等于已为旧任务补充真实证据。

契约支持 expectedOperationTypes、requiredOperationTypes、minimumSuccessfulOperations、maximumOperationCount、requiredEvidenceTypes、expectedOutputCount 和 completionConditions。额外的 inputManifest 绑定输入 ID/hash；processingCounts 可绑定业务覆盖统计，例如 30/160/759。

模型任务可以要求 MODEL_INVOCATION 至少 30 次；本地任务可以只要求 FILE_PROCESSING 至少 30 次。零模型调用是否异常来自批准契约，没有全局模型调用下限。

## Gate 校验

1. 当前 PlanVersion、ACTIVE Run epoch、execution head/generation 和契约 hash。
2. Evidence 实际文件、SHA-256/size、到期/撤销状态和归属。
3. Operation 成功必须有匹配 operationId/provider/fingerprint 的可信回执或核对证据，不能只数 Agent 消息。
4. 必须类型、成功次数、操作上限、成果类型及数量；PREPARED、活动中及 UNKNOWN Operation 阻止自动完成。
5. Manifest 输入快照、输出文件 Evidence、每个输出中的 inputId/inputHash 完整对应；缺失、重复、跨输入/跨 Attempt 引用被拒绝。
6. TEST_REPORT 绑定当前成果 snapshotDigest，所有 requiredChecks 通过。Agent 自报 TEST_REPORT 不参与可信检查。
7. requireSettledCosts 时该 Attempt 的费用全部结算；未知费用返回 UNKNOWN。
8. 可信运行时/系统 AGENT_EXECUTION_LOG 确认 quiescent；成功回执不自动证明 Agent 已停止。

自报文本作为 AGENT_SELF_REPORT 单独记录。当前 Task 的完成声称最多进入 REVIEW，未通过门槛不能 COMPLETED。旧 Attempt 自报也保留，但不修改新任务或当前成果。

| 结果 | 含义 |
| --- | --- |
| ACCEPTED | 自动执行证据条件满足 |
| REJECTED | 旧代际、损坏/错误证据、检查失败等明确冲突 |
| INCOMPLETE | 缺操作、成果、检查或停止依据 |
| UNKNOWN | 外部操作/费用未核对 |
| MANUAL_REVIEW_REQUIRED | 无法自动核对或需要独立语义审核 |

一个结果可有多个 reasons；明确错误优先于未知/缺失。MANUAL_REVIEW 保留不确定性，不伪装为 Provider 确认成功。自动接受在一个事务内写 GateResult、Attempt SUCCEEDED、Task acceptance/COMPLETED、历史、事件和 receipt。数据库 trigger 拒绝契约 Task 绕过已接受 GateResult 完成。

`reviewerRequired=true` 时本阶段返回 MANUAL_REVIEW_REQUIRED。没有真实 Reviewer、语义质量判定或 Project Manager；Fake 的 passed 测试记录只是测试平台模拟，不能报告成实际业务测试/真实模型成果已验证。

失败生成最小 [Incident Context](INCIDENT_CONTEXT_CONTRACT.md)。同一 completion key 重放返回原 GateResult；不同输入不能复用 key。Gate 不改变批准计划。
