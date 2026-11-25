# 任务状态机与验收

## 状态语义

| 状态 | 含义 |
| --- | --- |
| PENDING | 已纳入计划，依赖尚未满足 |
| READY | 依赖与批准有效，可竞争资源；并不代表 Agent 已启动 |
| DISPATCHING | 新增：已持久化 attempt/提交意图，等待接收回执；区分未发送与运行 |
| RUNNING | 上游已接收且运行身份有效；保存真实起点 |
| REVIEW | Agent 报告完成或成果可检查，正在进行任务级检查 |
| BLOCKED | 前置条件/权限/未知副作用/外部系统问题阻塞，必须有 reason 与解锁条件 |
| PAUSED | 新增：用户暂停、计划冻结或 Run 暂停，区别故障阻塞 |
| COMPLETED | 任务级验收通过，成果绑定快照 |
| FAILED | 本次任务未满足标准，当前尝试已失败/隔离；是否重试由策略另定 |
| CANCELLED | 取消意图已落实，活动执行停止或已不可影响有效成果；终态 |

保留 FAILED→READY 的显式有限重试路径，创建新 attempt 而不改写旧 attempt。COMPLETED、CANCELLED 是该 task revision 的终态；标准/输入变化创建新 revision。

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> READY: 依赖与批准满足
    READY --> DISPATCHING: 领取资源与预留预算
    DISPATCHING --> RUNNING: 收到有效回执
    DISPATCHING --> BLOCKED: 提交结果不明
    RUNNING --> REVIEW: 报告完成及成果定位
    REVIEW --> COMPLETED: 任务验收通过
    REVIEW --> FAILED: 检查或审核失败
    RUNNING --> FAILED: 确认失败并隔离
    RUNNING --> BLOCKED: 断连或停滞待诊断
    BLOCKED --> READY: 阻塞解除且旧执行已处理
    FAILED --> READY: 授权内有限重试
    READY --> PAUSED: 暂停
    RUNNING --> PAUSED: 冻结并隔离
    PAUSED --> READY: 恢复前核对
    PENDING --> CANCELLED: 作废
    PAUSED --> CANCELLED: 取消落实
    COMPLETED --> [*]
    CANCELLED --> [*]
```

图展示主要路径，以下表格和通用守卫定义完整规则。

## 转换规则

| 转换 | 触发者/条件 | 原子效果 |
| --- | --- | --- |
| 创建→PENDING | 批准图激活 | 保存 spec、依赖、版本、task.created |
| PENDING→READY | Core 检查全部必需边，Run ACTIVE | 保存 ready 时间；优先级不能绕过依赖 |
| PENDING→READY（Integration Gate） | 仅 `Core.releaseIntegrationTasks` 在持久化 `delivery.integration_accepted` 后释放 | 仍需全部普通依赖；`TaskSpec.integrationGate` 不会被普通依赖事件绕过 |
| READY→DISPATCHING | Core CAS、模型/Agent 能力、预算及资源通过 | 新 attempt、递增 fence、租约、预留与 Operation |
| DISPATCHING→RUNNING | Adapter 可归属回执，版本及 fence 有效 | 保存外部执行 ID、起始定时器、task.started |
| DISPATCHING→BLOCKED | ACK 超时且是否提交不明 | Operation UNKNOWN，禁止新 submit |
| RUNNING→REVIEW | completion claim/可核对结果 | 保留 Agent 声明，冻结验收快照，启动检查器 |
| REVIEW→COMPLETED | Acceptance Engine 全部门槛成立 | Acceptance、任务终态、释放资源、task.completed |
| RUNNING/REVIEW→FAILED | 已确认错误/不合格且副作用受控 | 保存错误证据、旧 attempt 结论，Incident/失败事件 |
| 任意非终态→BLOCKED | 权限、预算、证据缺口或依赖失败 | reason、incident_id、解锁条件；活动 attempt 撤权 |
| 任意非终态→PAUSED | 用户/计划切换冻结 | 撤销派发资格，取消或隔离活动 attempt |
| BLOCKED/PAUSED→PENDING/READY | 程序核对后解除原因 | 按当前依赖重算；重新派发使用新 attempt |
| FAILED→READY/PENDING | 限次、预算、退避、根因处理均通过 | 记录 retry decision，旧证据不删除 |
| 任意非终态→CANCELLED | 有取消授权且已停止或完成强隔离 | 撤租约，终态并保留取消证据 |

运行中发出 cancel 请求时保持当前状态并设 `control_status=CANCEL_REQUESTED`；达到超时先 BLOCKED，待确认停止或工作区/网络能力被隔离才能终结。不能因界面点击了取消就释放写资源供新 Agent 使用。

超时是事件/错误原因，非独立任务状态；task.timeout 进入撤权/核对流程。重启不自动 FAILED，先验证外部执行仍在、是否能重新接入。暂停后的原进程不能直接恢复写权限；若支持可靠原生 resume，要建立新的控制租约并核对 checkpoint，不能假定内存状态可恢复。

## 四种“完成”的区分

| 层级 | 事实字段/证据 | 能否完成 Task / 解锁依赖 |
| --- | --- | --- |
| Agent 自报完成 | completion_claim、原生 stop reason | 否，只触发 REVIEW |
| 实际成果存在 | change_status、baseline/head、Diff hash/输出清单 | 否，先验证任务是否要求代码变更 |
| 自动检查通过 | checks_status、命令、退出码、报告、环境、snapshot | 仍需全部任务门槛；不能替代里程碑 Reviewer |
| 任务验收通过 | task Acceptance，必要时包含任务级人工/AI 复核 | 是，解锁 task_completed 边 |
| 里程碑审核通过 | Milestone ACCEPTED、独立 Reviewer 结论、snapshot | 解锁 milestone_accepted 边，可能结束 Run |

不要求每个任务都有代码 Diff：分析任务允许设计文档或结构化输出。没有测试条件时必须在批准标准中写出替代验收，不能将“未运行测试”显示为 PASS。代码“已修改”和“修改正确”分别记录。

## 验收契约

Task spec 必须列 requirement_ids、expected_outputs、allowed_paths、check_commands/structured_checks、evidence_requirements、progress_contract、预算/超时、是否需要 task Reviewer。检查器在隔离 runner 捕获执行命令、退出码、stdout/stderr、工具版本、时间、成果摘要；Builder 的文本报告是低信任证据。

Reviewer 输出 target/version、snapshot_digest、criteria_results、evidence_ids、verdict、blocking_findings、residual_risks。FAIL 产生修复任务/新 attempt；NEEDS_HUMAN 使里程碑停留 NEEDS_HUMAN、Run WAITING_USER；PASS 也必须通过确定性的必需检查和目标匹配。

里程碑门槛在图中显式建模；不能让下游只依赖一个已完成 Task，而绕过本应阻断它的里程碑。Task 完成不等待它所属里程碑，避免循环；里程碑等待 Task，再控制后续 Task。

有效期统一守卫：project/run 身份、ACTIVE 计划、task revision、attempt、epoch/fence、lease、row_version、预算和权限。过期结果仅归档为 stale，不更新当前任务或预算授权；已实际产生的费用仍结算。

## Phase 3B-3 coordination notes

- A Task blocked after repair exhaustion stays `BLOCKED`; the PM cannot move it
  to `COMPLETED`. Only a trusted `HUMAN_ACTION_RESOLUTION` of
  `AUTHORIZE_REPAIR` may transition `BLOCKED → READY` with
  `{ quiescent: true, blockResolved: true, retryAuthorized: true }`. The next
  execution still creates a new Attempt and must pass the same Task Gate.
- `maxAttemptsPerTask` refuses a new Attempt before any external call. The Task
  remains blocked with an explicit attempt-limit reason.
- A Safe Drain of an old PlanVersion may move a running Task with unresolved
  external work to `BLOCKED` (quiescent) and its Attempt to `UNKNOWN`. The
  Worktree, fence and Operation are retained; `UNKNOWN` is never a reason to
  delete or replay.
- Plan activation still uses the existing `EXECUTION_MIGRATION_REQUIRED` guard:
  old Tasks must be quiescent and not DISPATCHING/RUNNING/REVIEW. Safe Drain
  establishes those facts before activation.

## Phase 3B-4 cost scheduling notes

- `TaskSpec.costPolicy` (IMMEDIATE / DISCOUNT_PREFERRED / DISCOUNT_REQUIRED)
  and `TaskSpec.costDeadlineAt` are approved plan data. They are scheduling
  intent, not new Task states.
- A deferred Task stays `READY`. It creates no Attempt, Session, Worktree or
  Operation; a `scheduled_wakeup` Timer and a durable cost decision record the
  next review.
- A running Task is not cancelled at a window boundary. A stale Timer cannot
  start an old-plan Task because activation cancels it and the driver re-checks
  the active PlanVersion and READY facts on wake.

## Phase 1A 实施澄清

转换表优先于简化示意图，共实现 35 条合法边。相同状态的不同请求拒绝；相同幂等请求在命令 receipt 层返回原结果。完成还要求显式静止/隔离事实，不能从验收证据自动推断 Agent 已停止。当前的执行/预算/资源/验收事实由受信调用方提供结构化引用，尚无采集器或真实执行服务；详见 [实现范围](PHASE_01A_IMPLEMENTATION.md)。
