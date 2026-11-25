# Phase 1B — Durable Event Engine

实现目标与边界由 [ADR 0005](DECISIONS/0005-durable-event-engine.md) 定义。沿用 Phase 1A 状态机、DAG 和事件日志；不接真实 Agent/LLM。

## 正常事件路径

1. Core 在同一 SQLite 事务写领域变更、事件、历史与命令 receipt。
2. COMMIT 后，SqliteUnitOfWork 向该数据库连接的 WakeSignal 发布即时提示；回滚不提示，提示失败不撤销已提交事实。
3. Worker 的 setImmediate 唤醒扫描器，按消费者游标分批读取已提交日志，将订阅事件物化为 Delivery；Delivery 与游标同事务提交。
4. 原子领取 Delivery，增加 attemptCount/leaseToken，保存 owner、expiry 和 CLAIMED 尝试记录。
5. 新事务核验 owner/token/expiry、Inbox、订阅与因果链。消费者只能通过上下文中的 Core 调用应用服务；Core 的事务端口绑定当前事务，不再次 BEGIN。
6. 业务效果、派生事件、Consumer Inbox、attempt 成功与 Delivery 确认在同一事务提交。没有“业务已提交、Inbox 尚未写”的正常窗口。
7. 派生 task.ready 事件再次提交后唤醒；内置消费者不订阅 task.ready，不形成反馈环。

消费者回调必须短且同步。注册拒绝普通 async 函数，执行时也拒绝 Promise 结果。不得在回调中执行 API、Agent、长作业；未来外部副作用必须通过独立 Operation/幂等任务边界。消费者为受信插件，不是恶意代码沙箱。

## Consumer Contract 与注册

EventConsumer 包含 spec（name、version、eventTypes、ordered、retry）与 handle(event, context)。Context 提供 Core、deliveryId、leaseToken 和稳定 key(action)，不暴露 SQLite/Repository。

ConsumerRegistry.register 后调用 EventEngine.register，持久化名称/版本/订阅/策略指纹。同版本契约漂移拒绝，需新版本。新版本独立 Inbox/Delivery，默认从历史开始；业务键默认不含版本，避免升级重复执行同一逻辑命令。确需新效果应显式定义新业务身份。

结果为 APPLIED 或 NOOP 加 detail，持久化于 Inbox。不存在的运行时消费者不会被该 Worker 领取；其积压仍保留供部署正确版本后处理。

## 三种幂等边界

| 记录 | 身份 | 含义 |
| --- | --- | --- |
| command_receipts（复用 1A） | key + 输入指纹 | 一个 Application 命令的结果，不是事件消费确认 |
| consumer_inbox | consumer name/version + event_id | 一个消费者对一条事件的原子成功及结果 |
| external_inbox | producer + message_id + 内容指纹 | 一条外部输入已被可靠规范化为本地事件 |

receiveExternal 只产生 external.message_received，不能伪造 task.completed；输入为经过校验的 JSON，不执行其中指令。该接口尚无网络传输、真实 Adapter 或外部认证。

replay(kind,id,source,reason) 必须显式调用，保留原始事件、全部尝试、Inbox 和审计。DEAD_LETTER 重置本轮 attemptCount、递增 replayCount，token 永不回退。SUCCEEDED 的重放是审计 NOOP，不删除 Inbox。若数据库显示成功但缺 Inbox，Recovery 隔离到死信，拒绝在证据不明时直接重做。

## Lease、顺序与重试

Lease 领取和消费是两个短事务。执行前后都验证 owner/token/expiry；过期或旧 token 不得更新结果。SQLite 写事务串行，因此同机多进程可同时持有不同工作的租约，但不会并发写入同一文件数据库。

默认同 consumer/version/aggregate 按 aggregateSequence 有序；早期 RETRY/LEASED/DEAD_LETTER 阻塞该局部流，其他聚合和消费者继续。ordered=false 显式关闭该约束。投递记录携带聚合 ID/序号，数据库触发器验证与原始事件一致，partial index 只索引未成功的阻塞项。

重试策略：maxAttempts、baseDelayMs、maxDelayMs、jitter。TRANSIENT_ERROR 和 UNKNOWN_ERROR 有限退避；PERMANENT_ERROR、CONFIGURATION_ERROR、VALIDATION_ERROR 直接死信。租约过期也耗费尝试。每次 CLAIMED 与终结均有记录；重放不会抹掉失败历史。与未来 Agent 开发任务的重试完全分离。

causationId/correlationId 沿用原有字段。Engine 默认因果深度上限 32，可配置 1..1000；检测循环或超过深度后隔离消费，避免自我产生事件导致风暴。未来很长的合法工作流需显式调整或建立新的授权根事件，不能靠无限重试穿透上限。

## Timer Service

createTimer(spec)、changeTimer(id,expectedRevision,dueAt|null)、claim('timer',owner)、fireTimer、replay('timer',...) 提供持久化定时能力。

类型：delayed_retry、task_timeout、scheduled_check、scheduled_wakeup。Timer 的 payload 是受校验 JSON。到期触发 task.timeout 或 timer.<type> 事件，不自动操作真实 Agent，也不把 task_timeout 当作任务已失败。

creation fingerprint 固定首次创建请求；同 dedupeKey、同原始请求返回当前 Timer，不重复创建。改期使用独立 revision CAS，撤销旧租约/token，重新开始该调度轮的尝试，保留历史。取消终态不触发。firedEventId、事件与 Timer SUCCEEDED 标记同事务；失败回滚后有限重试。Clock 来自注入的 Runtime.now，测试用 FakeClock 精确推进到期边界，无分钟级真实等待。

## Recovery 与关闭

Worker.start 先注册并完成 Recovery，之后才订阅通知并开始领取。恢复包含：游标追赶、事件/投递缺口检查、Inbox/Delivery 对账、过期 Lease 回收和有限重试。缺口修复只检查该消费者已扫描的范围，避免和扫描之后的新提交事件竞争。每个阶段事务化，中途进程退出后可幂等重入。未过期租约不抢占，死信不自动重放。

Worker 的正常路径由即时通知触发，最近 Timer/Retry 的到期时间用于设置定时唤醒；默认 5000ms、可配置 10..60000ms 的恢复扫描负责漏通知、跨连接/跨进程提交和 Lease 到期。SQLite 无跨进程推送，跨进程延迟受扫描周期约束，不宣称所有提交均零扫描延迟。

Worker ID 是一次运行实例的唯一身份，不能复用旧 ID；重启创建新 ID，旧记录保留。STOP_REQUESTED 不会被心跳覆写。stop 停止领取/定时器/监听，当前同步事务结束后才执行关闭逻辑，释放尚未执行的本实例租约并记录失败/重试，绝不伪造成功。SIGINT/SIGTERM 和持久化 stop 命令走同一路径。强杀仍依赖 Lease 和 Recovery。

## Schema 002

新增 event_consumers、event_deliveries、consumer_inbox、external_inbox、timers、engine_attempts、engine_replays、event_workers。001 SQL/checksum 不变；旧数据库增量升级，旧事件和任务保留。生成列为身份、状态、到期时间、租约与聚合序号提供索引。Inbox/外部输入/重放审计只追加，token 禁止回退。尝试为多态工作记录，由应用事务验证归属，不把多态 job_id 冒充单表外键。

## CLI

所有命令为 `npm start -- <command> <database-path> [arguments]`，需先 build。

| command | 参数与行为 |
| --- | --- |
| init / events | 升级初始化 / 查询原始日志，保留 1A 用法 |
| status / pending / deliveries / consumers | 总览 / 待投递及未分发事件 / 投递明细 / 消费者版本与积压 |
| dead | 消费者死信、原始事件、历史尝试与 Timer 死信 |
| timers / due | 全部 Timer / 已到期未执行 Timer |
| attempts | delivery\|timer、工作 ID，查看尝试历史 |
| replay / replay-timer | 工作 ID、操作来源、重放原因；不能遗漏原因 |
| worker | 可选单次实例 ID，前台运行 Worker，默认新 UUID |
| worker-stop | Worker ID，持久化请求；跨进程最迟下一扫描看到 |
| timer-create | JSON 文件路径（TimerSpec），创建持久化 Timer |
| timer-cancel | Timer ID、当前 revision |
| timer-reschedule | Timer ID、当前 revision、新 UTC dueAt |

查询输出含状态、等待/当前失败/死信数量、最后处理时间、最近错误；最近错误可能包含已成功任务的历史失败，不等于当前失败数。未启动 Worker/未注册消费者时，日志不自动假设应该被哪个未来消费者处理。

## 当前限制

消费者需受信短同步执行；无强制终止任意 CPU 死循环的进程沙箱。查询/状态列表目前未分页，SQLite 同步事务和 statement 分配仍有内存开销。Worker 记录为最后报告状态，崩溃实例的 RUNNING 不证明当前仍存活，应结合 lastSeenAt 和租约判断。没有真实 Agent 调度/恢复、AI 诊断、模型调用、预算或证据采集。
