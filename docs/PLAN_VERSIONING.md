# 动态规划和版本切换

## 不可变计划与授权

PlanVersion 包含原始需求引用、架构约束、任务 specs、DAG、进展契约、里程碑标准、模型/平台需求、预算、权限及复用策略。Markdown 是供人阅读的投影，机器运行依据是经过 schema/语义校验的版本化记录。

Planner 输出草案，程序验证 schema、图无环、引用存在、能力可满足、标准可执行、预算能覆盖检查和恢复，再由用户或预先授权的 policy 批准准确 hash。Planner 不拥有批准权限。

允许 PM 在批准图内调整 READY 任务的优先级、使用批准范围内的重试，不等于改图。需求、验收、权限、外传范围、预算上限或架构兼容性改变必须重新批准。用户可提前授权小范围、预算不增且不改变目标/标准的计划修订；记录可自动批准的条件，不将“夜间运行”解释为任意变更授权。

## v1 → v2 的事务流程

1. **定位影响**：Incident/PM 提出 change request，程序计算直接任务、下游依赖、共享产物、里程碑及资源锁的影响闭包。
2. **冻结**：同事务持久化 frozen set、增加受影响的控制代际、将非终态任务 PAUSED、生成取消意图。未受影响的运行工作可继续，但切换前必须确认新图中的归属。
3. **核对执行**：等待取消确认；不支持停止的 Agent 必须在旧隔离 checkout 中失去合并与模型出口权限。无法证明隔离时不得启动竞争写入者，保持 BLOCKED。
4. **规划**：给模型 A 提供原始约束、影响闭包、诊断证据和明确问题，生成 v2 及任务映射。
5. **验证与批准**：验证新图和复用证明，展示需求/费用/权限差异；需要用户时 WAITING_USER，旧任务保持冻结。
6. **原子激活**：检查 active version 仍为 v1（CAS），存 v2+approval、更新 active version/epoch、写映射和新任务状态、作废旧未完成任务、迁移有效预算归属、写 plan.changed。一次事务失败则维持 v1 冻结，不出现半个新计划。
7. **重启执行**：重算 READY；新 attempt 使用 v2 identity 和新 fence。迟到的 v1 回执仅归档。调用/计费已发生的记录仍留原 attribution，通过映射汇总，不能从费用中抹去。

对于未受影响的活动 attempt，第一版采用保守策略：切换前等待其结束或将其取消隔离，再为新图建立引用/新 attempt；不在切换中偷偷修改原 attempt 的版本。这样避免全局 epoch 切换后仍接受旧身份。

## 任务映射

| 映射 | 条件 | 数据处理 |
| --- | --- | --- |
| REUSE | 输入、处理器契约、输出 schema、标准兼容且证据完整 | 新任务通过显式复用 Acceptance 指向旧成果及兼容证明 |
| REPLACE | 目标保留但处理逻辑或输入改变 | 新 task revision/spec，旧未完成任务取消，记录 replaces |
| DROP | 新图不再需要 | 旧任务取消；保留历史成果，不能删除审计 |
| ADD | 新增工作/修复 | 新 task_id、依赖、预算、验收 |

旧 COMPLETED 不改为 CANCELLED；历史完成事实保留，只标记是否在新图采用。被新需求推翻的旧里程碑也保留历史接受记录，新图需新 milestone revision。

## 指纹不兼容实例

v1 包含“交给外部 Agent 建模”。诊断发现交接的 fingerprint schema 与当前 worker 不兼容，而且旧 v2 payload 未升级到预期 v3（这里的 v2/v3 是交接协议版本，不自动等于 Plan v2/v3）。

程序冻结交接及建模/汇总下游；Planner 判断应新增显式 payload migration/compatibility check；v2 计划声明新 producer contract 与 validator。历史切分成果若输入和切分契约未变可复用，旧建模意图禁止重发。完成小样本 canary 后才恢复剩余工作。详细推演见 [异常恢复](INCIDENT_RECOVERY.md)。

## 故障恢复与回退

切换前崩溃：恢复 frozen set 与取消意图，v1 保持不可派发。事务提交后崩溃：以 active v2 为准恢复 Outbox。不能靠回滚 Markdown 撤回数据库迁移。

要撤销 v2 生成 v3，显式引用 v1 中仍有效成果；不得将 active pointer 直接拨回使旧 Agent 复活。数据库结构迁移与 PlanVersion 是不同版本轴，恢复工具必须分别验证。

## Phase 1A 基础实现

依赖增删限 DRAFT，更新快照/hash/物化关系同事务；APPROVED 内容由数据库触发器冻结。当前只提供 `task_completed` 边、版本差异和原子激活，遇到活动/未隔离执行拒绝切换。旧成果复用、Agent 迁移、冻结闭包与权限审批系统尚未实现；本阶段的批准是受信内部命令记录，不能解释为已提供对外认证。见 [ADR 0004](DECISIONS/0004-phase-1a-boundaries-and-sqlite.md)。
