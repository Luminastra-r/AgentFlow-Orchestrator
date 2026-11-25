# Execution Attempts

Phase 1C，2026-11-03。Task 是批准计划中的业务目标；TaskAttempt 是一次业务执行；ExternalOperation 是其中一次可能产生外部副作用的动作。`engine_attempts` 仍只表示 Delivery/Timer 消费尝试，不能作为业务 Attempt。

## 绑定与状态

TaskAttempt 持久化 task/project/planVersion、attemptNumber、executionGeneration、Run epoch、assignedRole、adapter/session、contractHash、状态、时间和失败原因。`execution_heads` 保存每个 Task 当前有效 Attempt 与单调 generation。

| 当前状态 | 允许的下一状态 |
| --- | --- |
| CREATED | PREPARING, CANCELLED, INTERRUPTED |
| PREPARING | DISPATCHING, FAILED, CANCELLED, INTERRUPTED |
| DISPATCHING | RUNNING, UNKNOWN, FAILED, INTERRUPTED, CANCELLED |
| RUNNING | SUCCEEDED, FAILED, UNKNOWN, INTERRUPTED, CANCELLED |
| UNKNOWN | RUNNING, FAILED, INTERRUPTED, CANCELLED |
| SUCCEEDED / FAILED / INTERRUPTED / CANCELLED | 无；新执行创建新 Attempt |

领域表表示合法边；应用服务还检查当前计划、epoch、head、generation 和可信依据。不能把“存在合法边”理解为任意调用方可以改变状态。

`AttemptService.create` 仅接受当前 ACTIVE Run 的 READY Task，并要求执行契约。前次 Attempt 必须明确终止。`start` 建立执行身份；`acknowledge` 要求成功的 AGENT_DISPATCH Operation。`isolate` 要求匹配的运行时/系统隔离证据，转 INTERRUPTED 并将当前 Task 置 PAUSED、quiescent。成功只能由证据门提交。

## 恢复与版本切换

过期派发由 Operation recovery 转 UNKNOWN；相关 Attempt 转 UNKNOWN，Task BLOCKED。不能仅凭本地进程退出认定 Provider 未执行。

恢复先核对外部副作用，再隔离旧驱动、显式解除 Task 阻塞，创建新 Attempt。沿用 1A 的“重新派发必须使用新 attempt identity”，不伪造同一次 Agent session 已恢复。领域保留 UNKNOWN→RUNNING 的边，但本阶段没有真实平台的 session-resume 实现。

切换 v2→v3 前仍须证明旧执行已静止/隔离，调用原 `Core.activateVersion`。旧 Task 与新 Task 是不同版本实例；旧 Evidence、Operation 和费用保留原归属。旧结果不能完成新任务。相同 Task 重试时 generation 增加，旧 Attempt 不能预留/派发新工作。迟到的旧 Operation 可以记录结果和结算旧账，不修改新 Task。

事务内同时检查并更新 head、Attempt、Task、事件和 receipt。SQLite `BEGIN IMMEDIATE`、CAS、Run epoch 和 Operation dispatch token 共同防止并发覆盖；不依赖内存锁。

## 兼容边界

批准历史计划的 JSON/hash 不改写。未声明 executionContract 的旧 Task 保留 1A 入口，不自动宣称获得 1C 证据保证。新 Attempt 必须声明契约。契约 Task 的 COMPLETED 另受数据库 gate trigger 保护。

Task.execution 中原预算/资源 UUID 是 1A 控制面引用，不是已实现的真实平台资源锁。付费预算以每个 Operation 的持久化 Reservation 为准；真实进程树/OS 资源隔离仍待 Phase 2。

代码：`src/application/execution/attempts.ts`、`src/domain/execution/models.ts`、`src/domain/execution/state-machines.ts`。设计依据：[ADR 0006](DECISIONS/0006-execution-evidence-budget.md)。
