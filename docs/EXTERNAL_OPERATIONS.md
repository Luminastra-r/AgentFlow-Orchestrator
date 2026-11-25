# External Operations 与 UNKNOWN 核对

Operation 属于单个 Attempt。类型使用开放 Key，例如 AGENT_DISPATCH、MODEL_INVOCATION、FILE_PROCESSING、TOOL_EXECUTION、EXTERNAL_API_CALL；Core 不按真实模型名称判断业务。

持久化字段包括 provider/model、幂等 key、requestFingerprint、外部 ID、状态/时间、retrySafety、reconciliationStatus、错误、dispatchCount/maxDispatches、dispatchToken/lease、价格与预算引用。相同 provider/key 唯一，请求身份不可覆盖。

## 生命周期

| 当前状态 | 合法下一状态 |
| --- | --- |
| PREPARED | DISPATCHING, CANCELLED |
| DISPATCHING | ACKNOWLEDGED, UNKNOWN |
| ACKNOWLEDGED | RUNNING, SUCCEEDED, FAILED, UNKNOWN |
| RUNNING | SUCCEEDED, FAILED, UNKNOWN |
| UNKNOWN | RECONCILING, PREPARED, MANUAL_REVIEW |
| RECONCILING | SUCCEEDED, FAILED, PREPARED, UNKNOWN, MANUAL_REVIEW |
| MANUAL_REVIEW | RECONCILING, PREPARED |
| FAILED | PREPARED |
| SUCCEEDED / CANCELLED | 无 |

先提交 DISPATCHING 与 fence/receipt，再在数据库事务外 `adapter.submit`。Provider 回执作为独立来源 Evidence 写入，再以 token/lease CAS 提交状态。外部响应丢失或本地异常只产生 UNKNOWN，不推断 FAILED。同步和异步 Adapter 使用同一端口。

重复 dispatch command 的 receipt 不触发第二次 submit。已开始但未完成的 command 要求核对；改变 payload 指纹被拒绝。旧 token 不能提交当前状态。

## 核对结果与依据

`OperationAdapter.query` 接收 operationId、externalOperationId、key、fingerprint、type；返回 CONFIRMED_SUCCEEDED / CONFIRMED_FAILED / CONFIRMED_NOT_SENT / STILL_UNKNOWN / MANUAL_REVIEW_REQUIRED。每次应用核对追加不可改写的记录，包含时间、结果、Evidence IDs 和说明。

无查询能力进入 MANUAL_REVIEW；Agent 消息不能替代 Provider 依据。`resolveManual` 只接受可信 HUMAN_CONFIRMATION 的匹配 OPERATION_RECONCILIATION；人工确认结果不会自动把费用设为零，费用另用可信 Usage 结算。

## 安全重试

- CONFIRMED_NOT_SENT：回到 PREPARED，保留原预留，可显式重新发送；取消时可凭未发送依据释放预算。
- 已确认失败：计费必须先结清；非幂等调用可以在有限次数内显式重试，新一轮预算单独记账。幂等 Provider 的已失败 key 会返回原 receipt，要求新 Operation/key，避免重复计费。
- UNKNOWN：不支持幂等的调用禁止重发；先 query 或人工核对。
- 支持幂等：显式 authorizeRetry 后使用同 key/同 fingerprint；沿用已持有预算，次数受 maxDispatches 限制，默认 3，配置范围 1–10。

Fake Provider 对同 key 多次非幂等提交不能唯一定位时返回 STILL_UNKNOWN，不随意取某次费用冒充最新执行。

## Recovery

`recover()` 扫描过期 DISPATCHING/ACKNOWLEDGED/RUNNING/RECONCILING，递增 fence 并转 UNKNOWN。当前 Attempt/Task 分别转 UNKNOWN/BLOCKED；保留费用预留。已成功/失败但在费用结算前崩溃的操作也会将未结算费用标记 UNKNOWN。

CLI Worker 将此 hook 接入原 EventEngine 启动与恢复扫描。库使用者组合 EventEngine 时也应传入该 hook，或显式调用 recover。恢复不会自动发起付费请求或真实 Provider 查询。本阶段只注册 Fake Adapter；CLI 没有真实 Provider 配置。

状态、Evidence、结算可能分步提交，以“宁可保留未知/预留，不产生虚假完成/释放”为恢复原则。取消后未及释放的预留可用同一取消 key 重放完成；不自动删除历史。
