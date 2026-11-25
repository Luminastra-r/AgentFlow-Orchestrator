# Phase 01A 验收报告

PHASE：01A

STATUS：PASS

仅针对本阶段的确定性核心基础、持久化与自动化测试；事件自动调度和 Agent 恢复未实现，不在 PASS 范围。

## RUNTIME

| 项目 | 实际结果 |
| --- | --- |
| 操作系统 | Windows NT 10.0.26200.0，Node 报告 win32/x64；WMI 查询拒绝访问，不据此猜测商品名称 |
| Node.js | v24.22.1 |
| 包管理器 | 使用 npm 11.19.1；pnpm 11.25.0 可用但未混用 lockfile |
| TypeScript | 5.9.3，strict、noUncheckedIndexedAccess、exactOptionalPropertyTypes 等启用 |
| SQLite | node:sqlite DatabaseSync，实际 sqlite_version() = 3.53.4 |
| 驱动验证 | Windows 下文件数据库、WAL、FULL、外键、迁移、事务、写竞争、进程退出均通过 |
| 依赖 | zod 4.1.12、typescript 5.9.3、@types/node 24.10.1，package-lock.json 固定；无平台 SDK |
| Git | 2.53.0.windows.3 可用；工作目录仍不是 Git 仓库，未自行初始化 |

驱动比较、Node 目标版本的 SQLite RC 状态及选择理由见 [ADR 0004](DECISIONS/0004-phase-1a-boundaries-and-sqlite.md)。当前验证只覆盖上述 Windows 环境，不能推广为所有 OS/Node 版本已通过。

## DELIVERED

工程配置：package.json、package-lock.json、tsconfig.json、.npmrc、.gitignore、根 README.md。

领域：

- src/domain/models.ts
- src/domain/errors.ts
- src/domain/serialization.ts
- src/domain/task/state-machine.ts
- src/domain/task/dag.ts
- src/domain/plan/diff.ts

应用与端口：

- src/application/core.ts
- src/ports/unit-of-work.ts

基础设施和入口：

- src/infrastructure/runtime.ts
- src/infrastructure/persistence/sqlite/database.ts
- src/infrastructure/persistence/sqlite/unit-of-work.ts
- src/infrastructure/persistence/sqlite/migrations/001-core.ts
- src/index.ts
- src/main.ts

测试：

- tests/unit/state-machine.test.ts
- tests/unit/dag.test.ts
- tests/integration/core.test.ts
- tests/integration/database.test.ts
- tests/fixtures/helpers.ts
- tests/fixtures/process-worker.ts

文档：新增本报告、PHASE_01A_IMPLEMENTATION.md、ADR 0004、根 README；对 Phase 0 的索引/架构/领域/状态机/事件/计划/选型/路线/ADR 0003 追加本阶段说明，保留原设计正文与 Phase 0 完成报告。

CLI smoke 数据库：data/phase-1a-smoke.db（被 .gitignore 排除），仅初始化/事件查询，没有实际 Agent 工作。测试数据库保留在系统临时目录，不使用项目数据库，不通过删库处理失败。

另实际执行根 README 的本地库示例，data/agentflow.db 成功创建项目/计划/批准/激活，并查询到 READY 任务；没有启动任何执行器。

## DOMAIN

Project、Plan、PlanVersion、Milestone、Task、TaskDependency、DomainEvent 全部实现类型/schema/持久化；补充最小 Run、Acceptance、TaskTransition。UUID、UTC、rowVersion、内容版本/hash 分离。JSON 读写均经过严格 schema，Domain 不引用 SQLite 或平台类型，Application 通过 UnitOfWork/Repository 接口存取。

## STATE_MACHINE

10 个正式状态；10×10 矩阵测试覆盖 **35 条合法边、65 条拒绝边**。完成/取消终态不可直接回到运行；重试、恢复、回执、租约、依赖、计划生效、任务验收和静止事实均有守卫。

Agent 自报只进入 REVIEW；成果提交、检查通过、任务 Acceptance 和 Milestone ACCEPTED 分开记录。当前验收输入是受信调用者提供的结构化凭证，未实现真实检查器或证据文件采集；不能据此宣称已验证真实项目成果。

## DAG

创建版本时验证无环、自依赖、缺失引用和重复边；提供前置查询、READY 判断和可执行集合。DRAFT 支持增删，已批准图不可修改。A→B/C→D 集成测试证明必须等待全部前置任务完成；12000 节点链验证无递归栈问题。

仅实现 task_completed 边；artifact_validated/milestone_accepted 依赖种类尚未实现，输入会明确拒绝。

## PLAN_VERSIONING

支持创建、批准、当前版本、历史和差异，v1→v2→v3 已实测。批准后内容/hash/图不可覆盖，数据库触发器提供保护。激活 CAS 指针、旧任务取消/历史/事件、Run epoch 与 plan.changed 同事务。注入最后一个激活事件写失败后，所有相关数据保持切换前状态。

当前存在活动执行或未静止旧任务时拒绝切换；未实现执行迁移、成果自动复用或 Agent 取消器。

## EVENT_PERSISTENCE

完整持久化 envelope、类型化 payload、聚合序号与幂等键。Task 状态、转换历史、事件和命令 receipt 同事务；分别在事件、历史、Task 写入点注入失败均无部分提交。

稳定命令 key + 规范输入指纹防重复；同 key 不同内容拒绝；重启重放返回原结果。两个并发子进程提交相同命令，数据库只保留一条业务效果和一条对应事件。外部事件可将 producer/event_id 作为命令 key，但当前未提供自动接收/Inbox 消费服务。

## DATABASE

12 张表（含 schema_migrations）：必需的 9 张表，加 runs、task_acceptances、command_receipts。组合外键隔离版本/项目归属，唯一键防重复依赖与事件，索引支持状态/依赖/事件查询。

Migration 记录版本/名称/checksum/UTC 时间，可重复检查，不重复执行已应用迁移，检测漂移和过新数据库。失败迁移在同一文件上回滚 DDL/ledger，修复后重新运行成功。WAL 读可在未提交写事务期间看到已提交快照；独立进程争写由 busy timeout 有界处理，解除锁后原幂等请求成功。

真实子进程在 Task UPDATE 后、COMMIT 前 exit(23)，再次读取时状态/历史/事件/receipt 全部未生效；同一数据库原请求随后可成功。另验证已提交记录在生产进程结束后依旧存在。

## TESTS

| 检查 | 实际结果 |
| --- | --- |
| npm run typecheck | PASS |
| npm run build | PASS |
| npm run test | **146 项，146 通过，0 失败，0 跳过，0 取消** |
| 单元测试 | 123 项（状态矩阵/守卫 113，DAG/差异 10） |
| 集成测试 | 23 项（应用 9，数据库/多进程 14） |
| npm start -- init ./data/phase-1a-smoke.db | PASS，SQLite 3.53.4、WAL、迁移 1 |
| npm start -- events ./data/phase-1a-smoke.db | PASS，返回空事件集合 |
| 根 README 本地库示例 | PASS，任务 A 为 READY，未启动 Agent |
| npm run lint | 未配置独立 Lint，不虚报执行 |

未发现 any、ts-ignore/ts-nocheck、测试 skip/only。无测试使用真实 LLM API 或 Agent。故障注入包含真实文件 SQLite 和子进程，不用 mock 代替持久化验证。

## ARCHITECTURE_CHANGES

1. 明确表格与状态图优先级、同状态幂等处理层级，以及 DRAFT 依赖可编辑边界。
2. 补充 Plan 身份和最小 Run，活动版本只保存在 Plan；新增 receipt/acceptance 表用于幂等和完成守卫。
3. Phase 1 拆为 1A 存储/规则、1B 分发/消费/恢复；本阶段不提前实现原 Phase 1 全量能力。
4. Windows 实测后确定 TS/Node + node:sqlite，保留 RC/同步事务/目标版本限制；未选择最终开源许可证。

全部记录于 ADR 0004，并同步对应 Phase 0 文档增量说明。

## UNRESOLVED

- 当前受信控制事实/验收引用没有采集器、真实性验证或权限认证；不应直接暴露给不可信 Agent。
- Outbox Worker、消费者/Inbox/回执、定时器、自动重试/恢复、完整 Attempt/Operation 与外部副作用核对尚未实现。
- 当前 UnitOfWork 查询也使用短 BEGIN IMMEDIATE；只读连接/分页查询/备份工具需后续实现。
- Linux/macOS、其他 Node 24.x 与长时间负载未验证；OS 沙箱、进程树取消留后续执行层。
- 其他依赖类型、复杂版本复用/执行迁移及最终许可证尚待后续阶段。

上述是范围边界，不影响已实现的 1A 持久化/规则验收；不得将其报告为已经通过。

## NEXT_PHASE

建议 Phase 1B 实现：持久化 Outbox delivery Worker、消费者 receipt/Inbox、幂等处理、事件触发 readiness、延迟重试/死信、计时器与启动恢复；用故障注入验证投递中断、乱序、重复和重启。仍不接真实 Agent/模型；完整预算/Evidence/Attempt 服务先明确阶段，再独立验收。

**结论：已经具备不依赖任何 Agent 平台运行的核心基础。尚未具备事件自动调度、夜间自治或 Agent 恢复能力。**
