# ADR 0004 — Phase 1A 实现边界与 Windows SQLite 选型

状态：Accepted（依据本阶段明确实施授权）。日期：2026-11-02。

## 文档核对及最小澄清

已阅读全文档 20 份。TASK_STATE_MACHINE 的 Mermaid 只画主路径，表格才是完整规则；实现以表格为准，拒绝同状态无意义转换，同幂等请求则返回原结果。依赖删除/新增与计划不可变存在潜在冲突：仅 DRAFT 可改依赖，修改时原子更新快照/hash/物化图，批准后禁止修改，改动须创建下一版本。

Phase 0 没有单列 Plan 的身份；本阶段明确 Plan 是一个 Run 中的版本流。增加最小 runs 表及 Run 类型，createPlan 同事务创建 Run；Run 的活动版本通过唯一 Plan 的 active_version_id 查询，不重复存两个可漂移指针。增加 command_receipts 支持跨重启请求幂等，task_acceptances 保存任务完成所需结构化凭证。

PlanVersion 内容与批准记录冻结；ACTIVE/SUPERSEDED 是指针派生结果，不回写历史内容。旧任务语义不迁到新版本；原子激活把旧未终结任务取消，并切换指针/Run epoch。因为没有执行迁移器，存在 DISPATCHING/RUNNING/REVIEW 或未隔离执行时拒绝切换，不声称已实现 Agent 迁移。

状态机的运行/预算/接收/隔离事实由显式受信控制命令提供。本阶段保存/验证结构化事实，不实现事实采集器、真实 BudgetManager、Agent、权限系统或 Evidence Store；未来这些组件必须接管入口。库不是对不可信 Agent 暴露的服务。任务验收与里程碑验收分别存储，单独布尔自报不能直接完成任务。

## 运行时与驱动比较

实测 Windows NT 10.0.26200.0、win32/x64；Node 24.22.1、npm 11.19.1、pnpm 11.25.0、Git 2.53.0.windows.3 可用。WMI 查询被系统拒绝，使用 Environment.OSVersion 和 Node 平台信息；不以可能陈旧的 ProductName 注册表值判定 Windows 商品名。

| 方案 | Windows/版本/维护 | 事务、WAL、迁移与并发 | 结论 |
| --- | --- | --- | --- |
| node:sqlite DatabaseSync | 当前 Node 无额外安装即可加载，实测 SQLite 3.53.4；24.22.1 文档标 1.2 Release candidate，不能宣称 stable | 显式 SQL 事务、WAL、外键、busy timeout；短同步事务；迁移自己维护 | 选择，并隔离在 Infrastructure；锁定已验证 24.x 下限 |
| better-sqlite3 | 成熟 API、支持主要平台预编译；缺预编译时需本机构建，存在 native ABI/分发成本 | 同步 API、事务助手、WAL；同样单写者，迁移需应用管理 | 可行备选；当前不需要其高级扩展，为降低 Windows 分发负担暂不增加 native 依赖 |
| sqlite3 / node-sqlite3 | Node-API/native 分发与异步回调；官方仓库已归档 | 支持事务和 WAL，但异步回调不改变单写者事实 | 维护风险及事务上下文复杂度不适合新核心 |
| WASM/内存镜像类 | 可免 native 编译，但文件持久化/锁/备份边界额外复杂 | 不把导出内存文件当作等效可靠文件数据库 | 当前没有需求，暂不引入 |

不是因为内置就选择：所需能力少、短本地事务、当前 Windows 实测可用、没有额外 native 安装成本共同支持该选择；RC API 与同步阻塞是接受的限制。长查询/高并发需后续重新评估，不在事务中 await。Node 24.x 范围并不表示已测所有版本；本次精确验证 24.22.1。

TypeScript 固定 5.9.3，Node 类型 24.10.1，Zod 4.1.12 用于输入与持久化数据校验；Node test runner，无大型框架。实际类型兼容和测试结果见本阶段报告。

## 证据和边界

官方依据：[目标 Node 版本 SQLite 文档](https://raw.githubusercontent.com/nodejs/node/v24.22.1/doc/api/sqlite.md)、[better-sqlite3 官方 README](https://github.com/WiseLibs/better-sqlite3/blob/master/README.md)、[sqlite3 官方仓库](https://github.com/TryGhost/node-sqlite3)、[SQLite 事务](https://www.sqlite.org/lang_transaction.html)。查询于 2026-11-02。只实测所选驱动，没有声称安装测试其他候选。

WAL、外键、FULL 同步、独立临时数据库、迁移失败回滚/重跑、写锁竞争、重启和进程中断均列入集成测试。不实现 dispatcher/consumer/计时器/自动重试/Agent 恢复；Phase 1A 的 PASS 不扩大到 Phase 1B。
