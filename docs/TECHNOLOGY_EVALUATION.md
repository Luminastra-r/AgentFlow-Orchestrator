# 技术选型研究

状态：Phase 0 架构推荐，未安装/压测，Phase 1 根据验证结果锁定具体运行时与驱动版本。不因首个 Adapter 使用某语言而绑定 Core。

## 运行时比较

以下为本项目需求下的工程判断；没有虚构性能基准或团队语言偏好。

| 维度 | TypeScript / Node.js | Python |
| --- | --- | --- |
| 开发成本 | 统一事件/契约类型、JSON-RPC 与异步 I/O 直观；仍需运行时 schema 验证、构建和分发 | 原型、诊断脚本、数据处理快；类型注解不代替 schema，异步/同步 SDK 混用要隔离 |
| 跨平台 | 子进程/stdio 支持好，需验证 Windows .cmd、信号、native DB packaging | asyncio 子进程可跨平台，Windows event loop/打包也需验证 |
| 可靠性 | 可靠性来自事务、租约和幂等，不来自事件循环；CPU/同步 DB 操作不能阻塞控制面 | 同样需事务/租约；阻塞模型 SDK、日志处理和子进程读写需明确边界 |
| 可维护性 | discriminated unions 适合事件/状态；strict 编译和 runtime validation 配合 | dataclass/结构校验适合领域模型；需严格类型与线程取消约定 |
| 第三方扩展 | 对 ACP/前端/TS 插件开发便利；Core 契约仍应跨语言 | AI 工具/数据生态广；适配器可通过 IPC 独立接入 |
| 单机分发 | 需锁定受支持 Node 与 SQLite 驱动，处理 native addon 或内置 DB 的成熟度 | 需锁 Python/依赖及 wheel；平台 runtime 可独立封装 |

建议 **TypeScript/Node.js 作为 Core 候选首选**：核心以 I/O、状态机、协议和类型化事件为主，未来接口生态受益。Python 作为同等可行备选，尤其当实际维护者更熟悉 Python 或数据库/打包验证更优时。不得仅为了 Harness Python SDK 把整个产品改成 Python。

最终锁定门槛：Windows/Linux 的持久化并发与故障恢复、stdio 子进程、取消树、打包、契约检查、资源开销通过；记录 ADR 修订后开始大规模实现。具体 Node/Python 最低版本不是本阶段定案。

官方能力依据：[Node 子进程](https://nodejs.org/api/child_process.html)、[Python asyncio 子进程](https://docs.python.org/3/library/asyncio-subprocess.html)。文档存在不意味着两种方案已通过本项目的跨平台验收。

## 存储比较

| 维度 | SQLite + 本地文件 | PostgreSQL + 证据存储 |
| --- | --- | --- |
| 启动/维护成本 | 无独立数据库服务，适合个人机器 | 服务部署、账户、备份与升级运维更重 |
| 并发与可靠性 | 事务/唯一约束满足本地队列；WAL 单写者，短事务并处理 busy | 多并发事务和行锁更适合多 worker/多机；仍需防死锁 |
| 跨平台 | 单机目录、驱动包兼容需验 | 客户端跨平台，但用户必须运行数据库 |
| 可恢复性 | 同库状态+Outbox 原子；backup API 和证据清单配套 | 同样用 Outbox；备份/迁移流程更复杂 |
| 扩展 | 先压测再迁移；禁止放网络共享盘 | 多机/高写并发有明确需求时采用 |

推荐第一版 SQLite + 内容寻址的本地 Evidence Store。数据库驱动必须支持事务、外键、WAL 和可靠备份；具体版本锁定还需检查上游修复状态。PostgreSQL 为演进候选，不承诺只替换连接串就完成迁移。

依据：[SQLite WAL](https://www.sqlite.org/wal.html)、[PostgreSQL 锁机制](https://www.postgresql.org/docs/current/explicit-locking.html)。采用 PostgreSQL 不自动解决外部 submit 的原子性问题。

## 事件和队列方案

| 方案 | 优点 | 成本与局限 | 本项目结论 |
| --- | --- | --- | --- |
| 仅内存 EventEmitter / asyncio Queue | 简单、低延迟 | 崩溃丢失、无可恢复回执 | 仅作唤醒/内存加速 |
| 仅周期扫描任务状态 | 易实现 | 延迟、空转、漏掉原因链和原子意图 | 仅补偿，不作主调度 |
| SQLite Outbox + Inbox + operation/job 表 + timer | 同库事务、容易审计、单机部署轻 | 需要自行正确实现租约/幂等/恢复 | 第一版推荐；故障注入是上线前提 |
| 外部 Redis 队列等 | 多 worker 分发方便 | 多服务运维、双写一致性、仍要幂等 | 暂不选，不预设 Redis 等于可靠事务 |
| 独立工作流引擎 | 持久化工作流/计时/重试能力丰富 | 引入运行环境、SDK 约束和学习成本 | 大规模/长期流程复杂度超出自研可控范围时重新评估 |
| Kafka 类事件日志 | 大吞吐订阅与保留 | 运维重；不直接提供业务验收/外部幂等 | 当前无需求 |

“事件驱动”和“任务队列”互补：事件触发领域决策；队列表保存待执行操作；定时器提供到期触发；低频扫描修复漏唤醒。不能用队列消费成功代替任务验收成功。

## Agent 接入选择

ACP 优先验证可移植生命周期；SDK 比较遥测、取消及持久化细节；CLI 做显式降级；MCP 仅映射确有工具的能力。Harness ACP 官方支持的表面比完整平台少，必须按 [能力矩阵](AGENT_ADAPTER_CONTRACT.md) 逐项判断。

首选方案是 Harness ACP v1 + 可验证的模型出口/证据采集；若 ACP 无法满足首版的真实调用和硬预算门槛，先评估官方 SDK。若两条路径都不能满足，标记集成阻塞并保持手动模式，不以绕过验收/预算换取“首个 Adapter 已完成”。

## 迁移触发条件

多机执行、实测写锁争用影响调度 SLO、独立团队并发或远程访问成为明确需求，才评估 PostgreSQL/队列服务。事件 schema 与外部契约保持语言中立，但数据库迁移仍需数据校验、停机窗口/切换方案和回滚演练。

## Phase 1A 选型落地

Windows 当前验证锁定 Node 24.22.1 + TypeScript 5.9.3 + node:sqlite（SQLite 3.53.4）。对内置驱动、better-sqlite3 和 sqlite3 的维护/Windows 分发/事务对比及 RC API 风险记录于 [ADR 0004](DECISIONS/0004-phase-1a-boundaries-and-sqlite.md)。这不表示 Linux、进程树取消或全部 Node 24.x 已完成验证。
