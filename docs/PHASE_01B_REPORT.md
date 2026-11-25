# Phase 01B 验收报告

PHASE：01B

STATUS：PASS

PASS 仅覆盖可靠事件调度基础。没有实现真实 Agent 调度/恢复、自动 AI 诊断、模型调用、完整预算或证据采集。

## 开发前核查

现有工作区仍不是 Git 仓库，未自行初始化；未发现适用 AGENTS.md。已读取 Phase 0 架构文档、Phase 1A 实现和报告、ADR 0004；修改前执行原测试，146/146 通过。沿用原 Task/DAG/Plan/SQLite/事务命令服务，不重建数据库，不删除旧测试。

## DELIVERED

新增代码：

- src/domain/event/engine.ts：严格类型、消费结果、Delivery/Timer/Attempt/Inbox/Replay/Worker、RetryPolicy 与错误分类。
- src/ports/event-store.ts：事件存储事务端口和 WakeSignal。
- src/application/events/consumer.ts：Contract、Registry、执行上下文及 task-dependency-readiness。
- src/application/events/engine.ts：扫描、投递创建、原子领取、执行/确认、Inbox、有限重试、死信/重放、Timer、外部输入与 Recovery。
- src/application/events/worker.ts：即时唤醒、到期调度、低频恢复扫描、启动屏障、停止和关闭。
- src/infrastructure/persistence/sqlite/event-store.ts：同库事务存储实现和局部有序查询。
- src/infrastructure/persistence/sqlite/wake.ts：连接级提交后通知。
- src/infrastructure/persistence/sqlite/migrations/002-events.ts：增量 Schema、索引与约束。

修改代码：

- src/domain/models.ts：Timer/External 的向后兼容 payload 校验扩展。
- src/application/core.ts：绑定原事务执行消费者命令、因果引用和自动依赖检查，保持原状态机守卫。
- src/infrastructure/persistence/sqlite/unit-of-work.ts：仅在提交成功且有事件时通知。
- src/infrastructure/persistence/sqlite/database.ts：注册 migration 002，001 内容不变。
- src/index.ts：导出新模块。
- src/main.ts：状态/事件/投递/消费者/死信/Timer/尝试/重放/Worker CLI。
- package.json：增加可复现 bench 脚本，未增加依赖。

新增测试：tests/fixtures/event-helpers.ts、tests/fixtures/event-process-worker.ts、tests/unit/retry.test.ts、tests/integration/event-engine.test.ts、tests/integration/timers.test.ts、tests/integration/event-recovery.test.ts、tests/performance/events.ts。

原 tests/integration/database.test.ts 仅将假定“只有一个迁移”的版本/数量改为随 migration 列表计算，保留原迁移失败、漂移与恢复断言。

新增文档：ADR 0005、PHASE_01B_IMPLEMENTATION.md、PERFORMANCE_01B.md、本报告；同步根 README 和 docs 的索引、架构、事件引擎、路线图。原 Phase 0/1A 报告保留历史结果。

## EVENT_DISPATCH

同连接 COMMIT 后即时唤醒 Worker，测试将恢复扫描周期设为 60000ms，事件在随后的即时队列轮次已处理，无需等待扫描。回滚不发通知。Scanner 按持久化消费者游标物化 Delivery，游标和投递同事务；不同订阅消费者分别接收，不相关消费者无投递。

跨连接/跨进程没有 SQLite 推送，低频扫描恢复漏通知；另有跨连接无本地 wake 的扫描集成测试。默认 5000ms，可配置；未宣称跨进程与同连接拥有相同即时延迟。

因果引用贯通派生事件，默认深度上限 32，专门测试自我产生事件的消费者被截断。内置消费者只订阅 task.completed/plan.changed，不订阅自己的 task.ready，无空状态反复发事件。

## INBOX

Consumer Inbox 与业务变更、派生事件、attempt 和成功确认同事务。command_receipts 复用原应用幂等语义；External Inbox 独立解决 producer/message 接收去重。重复输入内容一致则返回原事件，冲突拒绝；外部 Inbox 写失败时规范事件也回滚。

消费确认故障、重开数据库、成功后显式重放、重复 Delivery 对账均证明业务效果不重复。成功记录的重放为审计 NOOP。原始事件、Inbox、尝试与重放原因不被清除。未提供真实网络消息接入或外部认证。

## WORKER

领取提交后保存 owner、递增 token、expiry 和 CLAIMED 尝试。执行前后均验证；过期结果回滚，旧 Worker 不得覆盖新 Worker。测试包含两个进程争同一租约，以及旧进程暂停、新 Worker 完成、旧进程恢复后结果不变。

默认同 consumer/version/aggregate 有序；不同聚合可同时持有租约，不同消费者独立。SQLite 仍串行执行短写事务。前序死信只阻塞该局部流，不影响全局。

Worker ID 单次使用，防止旧实例释放新实例的同名工作。STOP_REQUESTED 不被心跳覆盖。关闭停止领取、取消唤醒并释放未执行租约，不标记成功；CLI 启动/持久化停止请求已实际测试。

## TIMER

支持创建、去重、查询、revision CAS 改期、取消、到期事件、有限重试/死信/显式重放。四种通用类型全部测试。修改/取消使旧 token 失效。精确到期边界用 FakeClock，无分钟级等待。

Timer SUCCEEDED、firedEventId、事件与尝试成功同事务。注入事件写失败及进程在标记前退出，结果均无半提交；恢复最终只产生一条对应事件。

## RETRY

TRANSIENT_ERROR / UNKNOWN_ERROR 有限指数退避；PERMANENT_ERROR / CONFIGURATION_ERROR / VALIDATION_ERROR 直接死信。最大次数、最大延迟、jitter 可配置且有测试，Lease 过期同样耗费尝试。死信不自动无限重放，人工重放记录来源与原因，保留全部历史。

当前重试仅用于 Delivery/Consumer/Timer；没有借此实现或宣称真实 Agent 任务重试。

## RECOVERY

Worker 启动先 Recovery，再开始领取。覆盖游标追赶、事件与 Delivery 缺口、过期 Lease、可重试工作、到期 Timer、死信和 Inbox 对账。缺口只修复已扫描范围，专门验证扫描与对账之间的新事件不会被物化两次。

| 故障注入 | 实际结果 |
| --- | --- |
| 事件 COMMIT 后生产进程立即 exit | 恢复发现持久化事件，消费一次 |
| Worker 领取后 exit | 原租约持久化，过期后有限恢复 |
| 消费事务中 exit | 业务、事件、Inbox 和确认全部回滚 |
| 业务与 Inbox 已写、确认前 exit | 同事务回滚，重新执行无重复提交 |
| 确认 COMMIT 后 exit | Inbox 已成功，恢复不重做业务 |
| 旧 Worker 暂停跨过 Lease，新 Worker 完成 | 旧进程恢复不能覆盖结果 |
| Timer 事件写入后、触发标记前 exit | 事务回滚，恢复只触发一次 |
| Recovery 创建 Delivery 时 exit | 当前批次回滚，再次恢复成功 |
| 两个进程同时 Recovery | 一条 Delivery、一个 Inbox、一次业务效果 |

这些使用真实 SQLite 文件和真实子进程，不用 Fake Worker 假装成功。FakeClock 只用于可控时间推进。

## DAG_AUTO_TRANSITION

正式依赖完成条件保持 COMPLETED。内置消费者通过现有 Core 检查当前版本和全部前置任务，仅改变 PENDING→READY，写历史和 task.ready。

自动测试：启动 Worker 后 A 为 READY；A 完成后 B/C 自动 READY；仅 B 完成时 D 保持 PENDING；C 完成后 D 自动 READY。测试没有手动调用 refreshReadiness，也未等心跳，扫描周期设为 60 秒。后续 READY 只产生一次且带 causationId；旧计划事件不能复活已取消历史任务。

没有启动真实 Agent 执行 READY 任务。

## PERFORMANCE

最终版本 Windows 实测，1000 条事件、2 个观察型消费者、2000 条投递；持久化积压后关闭并重新打开数据库再消费。

| 指标 | 数据 |
| --- | ---: |
| 连续写入 1000 条事件 | 1145.38 ms |
| 生成 2000 条投递 | 353.31 ms |
| 重启对账 | 39.57 ms |
| 恢复积压消费 | 8051.24 ms |
| 总计 | 9629.87 ms |
| 完成 / 失败 / 死信 | 2000 / 0 / 0 |
| CPU user / system | 5421 / 2031 ms |
| 消费阶段采样峰值 RSS | 298.04 MiB |

复现：npm run bench。原始 JSON 位于 `.test-data/phase-01b-benchmark-final.json`。方法、资源字段和非极限性能限制见 [性能报告](PERFORMANCE_01B.md)。高内存分配仍是后续优化项，不掩盖该数据。

## TESTS

- 修改前基线：146/146 PASS。
- 最终测试：**204 项，204 PASS，0 FAIL，0 SKIP，0 CANCELLED**。
- 原 146 项测试保留；新增 58 项（Retry 单元 9，事件/Timer/恢复集成 49）。
- npm run build：PASS。
- npm run typecheck：PASS。
- npm run test：PASS。
- npm run bench：PASS，2000/2000 核对成功。
- npm run lint：项目未配置，不虚报执行。
- TAP 结果：`.test-data/phase-01b-tests.tap`。
- Windows 既有 data/phase-1a-smoke.db 增量升级到 002，CLI init/status 实测通过，001 checksum 保持原值。

## MIGRATIONS

新增 002 durable-events，8 张表及索引/约束，不删除或重建原 Schema。001 checksum 为 `90df67b6e593d5ad175320a94182e8770f293fad0f69f445ca2e2043293adb31`，与 1A smoke 数据库一致。

另外用独立 v1 临时数据库写入 Project/事件后升级，数据保持不变。原迁移失败/修复重试和漂移测试继续通过，没有删库绕过失败。

## ARCHITECTURE_CHANGES

[ADR 0005](DECISIONS/0005-durable-event-engine.md) 明确了内部/外部 Inbox 与 command receipt 的层次、版本化消费者、局部有序和死信阻塞范围、事务确认、Token/Clock、启动恢复及关闭。

新增聚合生成列及阻塞项索引用于有序领取性能；因果链上限用于防循环。既有状态机完成语义、Core/Infrastructure 分层及模型/平台独立性保持。

## UNRESOLVED

- 仅当前 Windows/Node 24.22.1 验证；其他 OS、长期运行和更高规模未验证。
- 同步消费者要求受信且短时，当前不提供任意插件 CPU 死循环的强制终止沙箱。
- 状态列表未分页，statement/事务对象分配与约 298 MiB 基准采样峰值值得优化。
- 跨进程发现新事件依赖恢复扫描；崩溃 Worker 的记录是最后报告状态，需结合 lastSeenAt/Lease 判断存活。
- 没有真实 Agent/LLM、AI 异常诊断、完整预算、真实证据采集、外部 Operation 或权限认证。

## NEXT_PHASE

建议 Phase 1C 实现完整 Attempt/Operation 生命周期、外部副作用 UNKNOWN 核对基础、受控预算账本及证据引用验证；继续以本地 fake 执行边界和故障注入验证，真实平台留到后续独立接入阶段。

## 六项明确结论

1. **即时触发：是**，同连接提交后即时唤醒；跨进程通过恢复扫描兜底，非所有场景零轮询。
2. **可靠持久化消费：是**，至少一次投递加同库事务业务效果/Inbox/确认。
3. **Inbox 幂等：是**，内部消费与外部接收均有持久化去重。
4. **进程中断恢复：是**，上述真实进程故障注入均通过。
5. **自动衔接 DAG：是**，仅推进后续 READY，不执行真实 Agent。
6. **完全独立于真实 Agent 平台：是**，无平台 SDK/服务/模型 API 依赖。
