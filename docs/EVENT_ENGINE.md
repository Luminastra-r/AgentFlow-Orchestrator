# 事件引擎契约

## Envelope 与持久化

必需字段：event_id、type、schema_version、project_id、run_id、aggregate_type/id、aggregate_sequence、producer_id、occurred_at、received_at、correlation_id、causation_id、payload 或 payload_ref。任务事件另含 plan_version、task_id/revision、attempt_id、epoch、fencing_token；原生事件附 source_event_id/cursor。缺少关联时先进入未归属队列，不能猜测当前任务。

payload 只传必要事实与 Evidence 引用，不传密钥或整段源码。schema_version 是事件结构版本，不是计划版本。消费者支持已知结构；未知版本隔离并报警，不静默丢弃。聚合 sequence 由数据库分配，不按客户端时钟排序。

## 事件目录

下表为经过验证的领域事件。Agent 的自然语言/原生通知先作为 `adapter.*` 事实保存；不允许它伪造 `task.completed` 或预算事件。

| 事件 | 权威生产者 / 触发条件 | 订阅者及动作 |
| --- | --- | --- |
| task.created | Task Manager，已批准图实例化 | Core 检查依赖并形成 READY |
| task.started | Core，匹配 attempt 的接收/运行回执 | 定时器、PM 投影、报告 |
| task.progress | Core，经来源验证的进展指标/证据变化 | 重设有效进展定时器，PM 按策略聚合 |
| task.completed | Acceptance Engine，任务证据门通过 | Core 解锁依赖，检查里程碑 |
| task.failed | Core，确认 attempt 失败并记错误类别 | Incident 诊断、有限重试策略 |
| task.stalled | 持久化进展定时器，窗口内无有效进展 | Incident 去重、按需唤醒 PM |
| task.timeout | deadline 定时器，总时限或阶段时限到达 | Core 撤销资格、取消/隔离，Incident 核对 |
| agent.disconnected | Adapter 连接管理器，连接断开事实 | 暂停新派发，核对存活，不立刻重跑 |
| agent.recovered | Adapter，重新握手与身份核对成功 | Core reconcile；连接恢复不等于任务恢复 |
| milestone.reached | Acceptance Engine，指定任务/证据就绪 | Core 创建 Reviewer 活动、预留审查费用 |
| milestone.accepted | Acceptance Engine，检查与 Reviewer PASS 有效 | 解锁里程碑依赖及后续交付 |
| plan.changed | Task Manager，新版本原子激活 | Core 更新可派发集合，隔离旧版本回执 |
| budget.exceeded | Budget Manager，预留失败或结算越限 | Core 停止作用域新调用并取消可控活动 |

辅助事件：`task.ready`、`task.blocked`、`task.review_requested`、`task.cancel_requested`、`attempt.cancel_confirmed`、`evidence.registered`、`acceptance.failed`、`milestone.rejected`、`plan.change_requested`、`model.call_started/finished/unknown`、`budget.reconciled`、`incident.opened/resolved`、`run.paused/resumed`。新增事件须定义生产者、schema 与状态效应。

## 不丢失与幂等

1. **状态与发布同事务**：领域状态变更、审计记录和 Outbox 行同一数据库事务提交。事务回滚则都不成立。
2. **通知与投递分离**：提交后唤醒 dispatcher；唤醒丢失可由持久化未投递索引/启动扫描找回。扫描属于队列修复，不是主要任务调度。
3. **消费事务**：领取消费租约后，同事务检查 `(consumer_id,event_id)`、读取最新状态、执行 CAS、写子事件与处理回执；提交后 ack。崩溃再投递也无重复领域效果。
4. **外部边界**：消费事务只写 Operation intent，不能直接持锁调用外部 Agent。外部 worker 处理 intent，利用稳定 dispatch_key 与查询协调 UNKNOWN 状态。
5. **原生事件入口**：先持久化 Inbox，再 ack 支持确认的上游。上游不支持重放/ack 时，记录可观察性缺口，通过结果/日志核对，不声称能找回从未收到的瞬时通知。
6. **顺序**：聚合 sequence 串行；跨聚合允许乱序，资格判断读当前数据库。检测序号缺口先缓冲并尝试重放；不直接完成任务。

进度事件可合并投影但不能删改原始验收证据。重复日志行不是新的有效进展；对相同 checkpoint/hash 不重置停滞计时器。

## 避免循环、重试风暴与重复调用

- 事件描述已发生事实，命令请求动作；不能将每个 progress 都转换为一次 PM/Planner 调用。
- 消费者只能在状态真正变化时写子事件；同状态重复转换返回已有结果。
- Incident 用 task revision、阶段和异常类别去重；相同问题处于诊断中不再创建 PM。
- 每个 Incident 配诊断调用数、恢复次数、升级次数、冷却时间和因果链深度上限。建议默认 2 次 PM 诊断、1 次 Planner 升级，均受预算约束。
- transient delivery failure 使用指数退避加抖动；业务拒绝不无限重投。超过投递次数进入 Dead Letter，记录可重放原因和管理员命令。
- 人工重放默认只更新投影/补内部派发意图，不自动重做外部副作用；需显式新 operation 并保留原关联。

## 子 Agent 完成与心跳

只有被 AgentFlow 建模为独立 Task 的子工作才会解锁 DAG。平台内部子 Agent 的结束先归属父 attempt，父级完整结果进入 REVIEW。平台语义完成之后，任务验收通过的 `task.completed` 才触发下游。

持久化定时器分 `start_ack_deadline`、`first_effect_deadline`、`progress_deadline`、`absolute_deadline`、`lease_expiry`。事件到达直接触发处理；最近到期时间唤醒定时器，低频扫描作为补偿。连接 heartbeat 仅证明通道存活，不计作研发进展。

## 崩溃窗口验收设计

| 注入点 | 预期结果 |
| --- | --- |
| 状态写入前/事务未提交 | 无任务变化、无可见 Outbox |
| 已提交但未发送唤醒 | 启动或补偿扫描发现 Outbox |
| 消费提交后 ack 前 | 再投递命中回执，不重复写新 attempt |
| 外部收到 submit、ACK 尚未持久化 | UNKNOWN，查询/幂等核对，禁止盲重发 |
| 过期 attempt 晚到 completed | 留存 stale evidence，不改变当前 Task |
| 定时器与完成回执同时到达 | 按 CAS/current state 决定；超时不覆盖已完成，过期结果不越权 |

这些是后续必须执行的故障注入用例，本阶段未运行系统测试。

## Phase 1A 增量

已实现同库事务事件、状态历史、稳定请求 receipt、序号及查询，并验证事务失败/进程中断不留部分提交。events 表是后续 Outbox 输入，尚无 delivery Worker/自动消费者/Inbox/消费回执和恢复调度；上述完整至少一次投递目标留给 Phase 1B。证据见 [Phase 1A 报告](PHASE_01A_REPORT.md)。

## Phase 1B 增量

已实现投递 Worker、消费者 Inbox、外部输入去重、Lease/Fencing、Timer、有限重试/死信/显式重放和 Recovery。默认顺序范围为 consumer/version/aggregate，前序死信阻塞该局部流。即时通知只覆盖同数据库连接；跨进程/漏通知由恢复扫描补偿。因果链上限与自我触发保护、事务确认及完整接口见 [1B 说明](PHASE_01B_IMPLEMENTATION.md) 和 [ADR 0005](DECISIONS/0005-durable-event-engine.md)。
