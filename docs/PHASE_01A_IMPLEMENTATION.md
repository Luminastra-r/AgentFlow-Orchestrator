# Phase 1A 实现说明

当前实施只覆盖基础持久化和确定性业务规则，不将 Phase 0 的全量未来架构标成已实现。工程直接依赖共 3 项：运行时仅 Zod，开发依赖为 TypeScript 和 Node 类型；另有 undici-types 传递依赖。

## 领域与身份

所有实体 ID 使用 Runtime 端口生成 UUID v4（Node crypto.randomUUID）；创建/更新时间由 Runtime.now 产生毫秒精度 UTC ISO 字符串。实体有 rowVersion，任务另有 taskRevision，计划内容另有 version/contentHash，事件有 schemaVersion/aggregateSequence。Zod 严格 schema 校验命令、写入实体和读出的 JSON；没有核心数据的 `any` 转换。

Project 保存项目身份和路径元数据；Plan 是一个 Run 的版本流；Run 是最小持久化容器，当前仅维护 DRAFT/ACTIVE 及 epoch，不含调度生命周期。计划的活动指针是唯一事实源，Run 通过唯一 Plan 关联查询，避免双写漂移。

Task 在 createVersion 中物化，属于固定 planVersionId，spec 不可原地修改；Milestone 独立物化。计划 snapshot 保存要求、任务定义、依赖与标准。Phase 1A 仅接受 `task_completed` 依赖，其他 Phase 0 的 `artifact_validated/milestone_accepted` 边会被 schema 明确拒绝，后续阶段补充，不能静默按任务边处理。

## Application 命令与查询

| 方法 | 行为 |
| --- | --- |
| createProject / createPlan | 幂等创建，Plan 同事务创建最小 Run |
| createVersion | 最新历史版本作为 parent，递增内容版本，校验图并物化任务/里程碑/依赖 |
| changeDependency | DRAFT 中增删，校验环/自依赖/不存在/重复，原子更新快照/hash/关系表 |
| approveVersion | 精确 rowVersion + hash + actor，记录批准引用；批准后 DB 触发器禁止更新 |
| activateVersion | 校验批准、CAS 活动指针、只向前切换；旧非终态任务取消及历史/事件、Run epoch 和指针同事务 |
| transition | 严格状态机、CAS、历史、事件、验收凭证同事务 |
| recordSubmission | 当前 REVIEW 中提交精确成果快照引用，校验租约和代际；不代表测试通过 |
| refreshReadiness | 显式重算 PENDING→READY，不创建后台执行器 |
| acceptMilestone | 所有必需任务完成且汇总快照匹配，记录独立审核证据；不修改 Task 完成语义 |
| getProject/getPlan/getRun/getVersion/getTask | 按 ID 查询并校验数据 |
| currentVersion/history/diff | 当前指针、历史版本及基础差异 |
| tasks/milestones/predecessors/executable/taskHistory/events | 物化对象、前置条件、可执行任务、状态历史和事件查询 |

executable 只返回当前 ACTIVE Run/计划的 READY 任务；查询没有自动改变状态。未来 Consumer 必须调用相同命令入口，不能直接改 Task.status。

## 状态和证据守卫

包括 PENDING、READY、DISPATCHING、RUNNING、BLOCKED、PAUSED、REVIEW、COMPLETED、FAILED、CANCELLED。35 条合法边、65 条拒绝边（包含同状态请求）覆盖 10×10 组合。相同幂等请求在状态机前命中 receipt，所以重放不会因实体状态已前进而重复执行。

READY 需要计划有效和依赖完成；DISPATCHING 需要预算/锁引用、attempt、epoch、未过期 lease；RUNNING 需要匹配回执；Agent completion claim 只到 REVIEW。COMPLETED 需要匹配 task/spec/提交 snapshot 的 Acceptance、成果证据、全部必需检查及指定任务 Reviewer 通过。FAILED 重试显式授权，BLOCKED/PAUSED 恢复需解除原因，取消需静止/隔离事实；终态不回到运行。

控制事实均为受信内部接口输入，不是事实采集能力。本阶段不验证某个 Evidence ID 对应文件是否存在或某条供应商 reservation 是否真实分配；后续 Evidence/Budget/执行服务必须提供这些事实并保护调用入口。对外开放前还必须实现认证/权限，不把 schema 校验当安全边界。

## 事务事件与幂等

写路径：BEGIN IMMEDIATE → receipt key/fingerprint 检查 → 领域校验 → 插入事件/历史/验收（如需）→ Task CAS → receipt → COMMIT。SQL 实际插入顺序为事件、历史、状态，保证状态更新触发器可检查引用；事务外观察者只看到全部提交或全部回滚。

每个成功命令的 receipt 保存其规范 JSON 指纹与原始结果；不同 payload 复用 key 报 IDEMPOTENCY_CONFLICT。事务失败不留 receipt；进程重启后 receipt 仍在。外部事件由调用者提供 `producer/event_id` 形式稳定 key，当前没有自动 Inbox 或消费者。

事件含 event_id/type、aggregate_type/id/sequence、project/run/planVersion、payload、occurred_at/recorded_at、idempotency_key、schema_version、producer/correlation/causation。payload 为有限的严格结构，不接收未经验证的任意 JSON。查询日仅本地控制面，causation_id 可空；未来消费者接入时补完整因果链。

## Schema 与迁移

表：projects、runs、plans、plan_versions、milestones、tasks、task_dependencies、task_state_transitions、task_acceptances、events、command_receipts、schema_migrations。

主要实体采用严格校验 JSON 内容 + 持久化生成列，生成列承担关系键/索引/状态约束，避免 JSON 与关系键手动双写不同步。任务/事件数据的语义校验还依赖 Application/Domain，不能宣称数据库约束已经代替所有业务规则。schema_migrations 存版本、名称、SQL checksum、UTC 应用时间；有序升级、checksum 漂移或数据库比程序新时失败关闭。

数据库触发器保护已批准版本/图、任务定义、终态；状态更新必须有匹配事件/历史，完成必须有匹配验收。事件、历史、验收和 receipt 只追加。跨版本依赖和跨计划活动指针由组合外键拒绝。

迁移在事务内执行 DDL 与 ledger，失败整批回滚；测试在同一数据库修复迁移再执行，不删库。生产升级须备份与演练；当前不提供 downgrade/备份 CLI。迁移 SQL 作为版本化 TypeScript 资源随 build 打包，运行不依赖当前工作目录寻找 .sql 文件。

## 明确留给 1B 及以后

Outbox delivery Worker、消费者/消费回执、定时器、自动重试、Inbox、Operation 外部副作用核对、完整 attempt/lease 服务、预算分配、真实证据采集、权限系统、计划执行迁移、Agent 恢复。当前 plan switch 遇到活动执行会拒绝，不能声称完成“无损迁移”。
