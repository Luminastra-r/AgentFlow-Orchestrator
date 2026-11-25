# ADR 0005 — Durable Event Engine 与事务消费者

状态：Accepted（Phase 1B 实施基线）。日期：2026-11-02。

基线 146/146 通过。沿用 Phase 0 的 task_completed=COMPLETED 和 Phase 1A 的状态/计划/事务服务，不重建 Schema。Migration 002 增加消费者、投递、内部 Inbox、外部 Inbox、Timer、尝试与重放审计、Worker 控制记录。

内部 Inbox 按 consumer name/version + event 唯一，代表一次消费的原子成功；command_receipts 继续表示应用命令幂等，两者层次不同。External Inbox 按 producer/message 去重，在收到消息时原子写入规范事件，尚无真实外部接入。所有消息冲突校验内容指纹。

消费者必须是受信的、短同步事务处理器，只得到 Application Core 和稳定业务幂等键，不获得数据库/Repository。Core 复用同一事务的 UnitOfWork；业务效果、Inbox、投递确认及结果一起提交。异步/外部副作用不支持在此回调执行，未来须另建 Operation。

进程内通知仅在事件事务提交后发布。Worker 使用即时唤醒和最近到期时间定时器；启动及低频恢复扫描找回漏通知和跨进程提交。SQLite 没有跨进程推送，本阶段不声称跨进程零扫描延迟。

投递按消费者版本独立。默认同一消费者/同一 aggregate 按已有 aggregateSequence 有序；前序死信阻塞该局部流，不阻塞其他 aggregate/消费者。显式重放保留原事件/历史和 Inbox，不清空已完成业务效果。新消费者版本是新消费谱系，默认从历史扫描；应用幂等键默认不包含 consumerVersion，升级处理器不会自动重复同一逻辑命令。需要全新业务效果须显式定义新名字/业务键。

领取提交与消费事务分开，每次领取递增 token、校验 owner/token/expiry；处理前后都核验，过期结果整笔回滚。租约过期占用尝试次数，有限重试，未知错误也有上限。Timer 复用相同有限重试与 fencing 语义，触发标记和事件在同一事务。取消/改期撤销旧 token。

启动先做幂等 Recovery，再开放 Worker 消费；不抢占尚未过期的租约。Inbox 有成功但 Delivery 未确认则对账成功；Delivery 声称成功却缺 Inbox 则隔离到死信，避免未经证明重新做业务。所有恢复步骤事务化，恢复中断后可重入。

内置 task-dependency-readiness 只订阅 task.completed 和 plan.changed，不订阅自身 task.ready；旧计划事件成为 NOOP。只将满足依赖的 PENDING 任务改 READY，不启动 Agent。causationId/correlationId 沿用已存在字段，无需修改历史事件；Timer/External 的新 payload 结构为 schema v1 向后兼容扩展，002 为引擎表增加类型约束，旧 payload 保持可读。

不增加 LLM/Agent SDK、Web、预算分配、证据采集或真实任务恢复。单机多 Worker 仅并行领取/不同进程执行短事务，SQLite 写事务仍串行；不虚构跨系统 Exactly Once。

实施补充：Delivery 保存并校验 aggregateId/sequence，partial index 索引未成功的局部顺序阻塞项，避免每次领取回查全部历史事件。Recovery 的缺口修复只覆盖已扫描游标范围，防止和新提交事件竞争。Worker ID 为一次运行实例的身份，永不复用；心跳保留 STOP_REQUESTED。默认因果深度上限 32，循环/超限事件消费进入有限失败流程，防止自我产生事件风暴。
