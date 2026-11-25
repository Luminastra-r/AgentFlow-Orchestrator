# 总体架构

## 原则和拓扑

采用独立、本地优先的模块化单体控制面，外部 Agent 运行在独立进程/沙箱。模块是代码和接口边界，不要求独立服务。持久化数据库是控制状态事实源；本地不可变文件是大证据事实源。进程内通知只用于唤醒，不能承担唯一投递保证。

```mermaid
flowchart TD
    U[用户 / 通用会话入口] --> C[命令与权限入口]
    C --> O[Core Orchestrator]
    O --> T[Task Manager / Plan / Milestone]
    O --> X[Context Manager / Evidence Store]
    O --> G[Model Gateway]
    O --> A[Agent Adapter]
    A --> H[外部 Agent 进程 / 隔离工作区]
    H -.受控模型出口.-> G
    G --> P[获授权的模型供应商]
    T --> D[(本地事务数据库)]
    O --> E[Event Engine / Outbox / 定时器]
    E --> D
    E --> O
    X --> F[(本地证据文件)]
    X --> D
```

## 六模块边界

| 模块 | 唯一职责及接口 | 不负责 |
| --- | --- | --- |
| Core Orchestrator | 处理命令/事件；调度资格、租约、执行意图、角色唤醒、恢复编排；`handleCommand/handleEvent/reconcile` | 不解释供应商协议，不让 AI 直接写数据库 |
| Event Engine | 持久化 Outbox、消费回执、唤醒、延迟/截止定时器、退避和死信；`append/subscribe/ack/schedule` | 不决定任务完成、不做诊断推理 |
| Task Manager | Task/Attempt/Plan/DAG/Milestone 的聚合不变量；状态 CAS、版本替换、依赖就绪；`transition/activatePlan/recordAcceptance` | 不调用模型、不启动进程 |
| Context Manager | 四层信息索引、版本引用、按角色裁剪、脱敏；`buildBundle/resolveReference` | 不把摘要当事实源、不自定验收 |
| Agent Adapter | 平台能力探测、会话/执行控制、原生事件归一、证据定位；见契约 | 不决定依赖/重试/预算/计划 |
| Model Gateway | 供应商配置、角色路由、流/非流调用、用量账本、预算授权；见契约 | 不管理研发任务状态 |

所有状态变化通过应用事务协调器调用领域模块，模块共享同一事务边界；不做六套相互不同步的数据库。数据库接口由核心定义，具体驱动为基础设施实现。

## 四项附加能力如何归属

- **Incident Manager**：Core 内部的独立领域组件，持有 Incident 生命周期和诊断策略；需要单独接口及数据，但无需服务化。PM 提供判断，程序执行被允许的恢复命令。
- **Budget Manager**：Model Gateway 内部共享预算账本组件；Adapter 调度、外部工具费用也先向它申请预留。所有角色共用一套原子预算，不能分别计算后越过总额。
- **Acceptance Engine**：Task Manager 内部组件；接收受信检查器及 Reviewer 结论，检查证据与范围，推进任务及里程碑。检查器执行由 Core 调用隔离 runner。
- **Evidence Store**：Context Manager 内部独立存储端口；大文件与元数据分离，复用到诊断/验收/报告。不是新的常驻服务。

## 一条任务链的数据流

1. 批准命令校验权限、基线与计划 hash；一个事务激活计划、创建任务及 Outbox 事件。
2. dispatcher 提交后唤醒消费器；消费者领取事件并读取数据库当前状态，计算满足依赖的任务。
3. 同一事务以 CAS 领取 READY 任务、获取写资源锁、创建 attempt/fencing token、预留预算及 `submit` 执行意图。
4. 事务外执行 Adapter；得到真实接收回执才进入 RUNNING。数据库锁不跨网络调用持有。
5. Adapter 事件先落地 Inbox；Core 验证 run/plan/task revision/attempt/epoch 后推进状态。完成报告只进入 REVIEW。
6. 检查器在绑定快照上执行，Acceptance Engine 接收证据；Task 完成事务写出 `task.completed`。
7. 事件直接解锁下游；里程碑就绪事件唤醒 Reviewer，无需等待下一次心跳。

## 一致性、恢复和外部副作用

设计承诺：本机持久存储正常且提交成功的内部状态/事件不因控制进程重启丢失；至少一次投递加幂等消费。不承诺硬盘损坏也不丢失，不宣称外部调用 exactly-once。

外部提交必须有 durable operation intent、stable dispatch key、状态 `PREPARED/SENDING/ACKED/UNKNOWN/RESOLVED`。发送后、存回执前崩溃属于 UNKNOWN：能查运行/幂等接收则核对，否则暂停并隔离旧执行，不能盲发。同样适用于模型调用、工具调用、取消与成果发布。

单机数据库默认建议 SQLite：短写事务、外键、唯一约束、WAL、`synchronous=FULL`、busy timeout 和有界重试；数据文件不放网络盘。采用完整备份接口并同时处理证据文件；不直接拷贝一个正在写入的 `.db`。SQLite 驱动/版本与具体运行时仍须 Phase 1 锁定。[WAL 官方说明](https://www.sqlite.org/wal.html)

启动恢复顺序：独占调度租约→迁移/完整性与证据检查→恢复 Inbox/Outbox→核对活动 Agent/UNKNOWN operation→处理到期租约与预算预留→重算 READY/DAG/里程碑→恢复定时器→开放派发。PM 离线不阻塞这条程序路径。

## 并发与扩展

默认每仓库一名写 Builder；并行任务需独立 checkout、独立输出区及明确合并负责人。worktree 不是安全沙箱。读任务也需快照；验收快照期间不允许写入。资源锁覆盖 repository/path/output key，租约递增 token；旧 token 永不允许合并成果。

第一版不引入 Redis、Kafka 或 Kubernetes。数据库队列表提供可靠命令与定时器；内存队列加快唤醒。只有实测证明多机/高写并发需求时，再评估 PostgreSQL 或专用队列。细节见 [事件设计](EVENT_ENGINE.md)、[技术比较](TECHNOLOGY_EVALUATION.md)。

## Phase 1A 实现状态

已实施领域规则、事务协调端口、SQLite 和可靠事件存储。事件分发、消费者、持久化计时器、预算服务及执行恢复仍未实施；不将本章完整目标当成已完成能力。具体边界见 [ADR 0004](DECISIONS/0004-phase-1a-boundaries-and-sqlite.md)。

## Phase 1B 实现状态

Event Engine 的分发/确认/有限重试/Timer/启动恢复已实施，Core 通过绑定当前 UnitOfWork 复用业务守卫；消费者不直接接触数据库。只自动衔接 READY，不执行 Agent。预算、真实证据、外部 Operation 和 AI 异常诊断仍未实施。具体边界见 [ADR 0005](DECISIONS/0005-durable-event-engine.md)。

## Phase 1C 实现状态

已增加独立业务 Attempt、外部 Operation intent/fence/reconciliation、契约门槛、Evidence 文件与来源、预算 Reservation/Ledger/Pricing Snapshot，以及最小 Incident Context。SqliteExecutionStore 复用原 UnitOfWork，让 Task、执行对象、receipt 和事件共享短事务；网络/Adapter 调用在事务外。Worker recovery hook 扫描执行 UNKNOWN 与费用结算窗口。

Fake Provider 独立存储外部副作用，真实 Agent/Model Gateway/Project Manager 尚未实现。上文 Phase 0 的 SENDING/ACKED/RESOLVED 是概念态，1C 正式状态以 [EXTERNAL_OPERATIONS](EXTERNAL_OPERATIONS.md) 为准。原批准计划保持 JSON/hash 不变；契约任务必须经数据库 Gate 完成。变更与兼容边界见 [ADR 0006](DECISIONS/0006-execution-evidence-budget.md)。

## Phase 2A 实现状态

AgentAdapter 与 OperationAdapter 分层，AgentOrchestrator 桥接原执行/预算/证据服务。标准 ACP stdio 客户端与独立 Fake Peer 已实现；没有安装或调用真实 DSH。原始 Evidence/归一 receipt/Outbox 原子写入，EventEngine 消费者只写持久化 observation work，AgentWorker 再调用原 Gate；不在同步消费事务中做网络调用。

Session/dispatch/cancel 表记录外部控制事实，不复制业务 Task 状态机。取消未知须保留预算并另获可信隔离依据；真实 OS 限权和 DSH 运行验证仍缺。新增 Migration 004 和 [ADR 0007](DECISIONS/0007-agent-adapter-acp.md)，完整状态见 [2A 报告](PHASE_02A_REPORT.md)。
