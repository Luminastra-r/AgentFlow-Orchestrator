# 官方研究记录与验证边界

Phase 2A 于 2026-11-03 重新核查同一官方提交、ACP 源码/版本及具体能力，详见 [DSH Adapter 研究](DEEPSEEK_HARNESS_ADAPTER.md)。下文保留 Phase 0 历史研究；没有真实 DSH 安装运行结果。

查询日期：2026-11-02（Asia/Shanghai）。只以官方协议、官方仓库/文档和许可原文作为技术事实依据。网页主分支可能变化；固定提交用于可重复核查。本文不声称已运行任何 Agent 或下载/安装其依赖。

## DeepSeek Harness 版本基线

通过 GitHub 连接读取 `commits/master` 得到快照提交 **ce7073d51254c26cd63b22a60835b8f948deb447**，提交时间 2026-10-29T16:13:15Z。[固定提交](https://github.com/deepseek-ai/deepseek-harness/commit/ce7073d51254c26cd63b22a60835b8f948deb447)

已读取固定提交的根 package.json、apps/cli/package.json、python/sdk/pyproject.toml、python/sdk/README.md、packages/bundle/acp-app/README.md、packages/acp/acp/README.md、packages/sdk/server/README.md。

根包及 CLI 源码包版本均为 **0.2.2-alpha.2**，根包声明 Node `>=24.9.0`；这只是该源码快照要求，不是 AgentFlow 的版本选择，也不等于已确认最新 npm 发行版。[根包](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/package.json)、[CLI 包](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/apps/cli/package.json)

Python SDK 源码元数据为 **0.0.0.dev0**，依赖同版本 runtime wheel，Python `>=3.10`。不能将这个开发占位版本写成实际已发布可安装版本；Phase 2 须另外确认发行包及 runtime 的精确对应。[Python 元数据](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/python/sdk/pyproject.toml)

## Harness 能力核查

| 主题 | 官方可确认的事实（非本地运行验证） | 尚不能推断 |
| --- | --- | --- |
| CLI 入口 | `dsh --profile acp`、`sdk`、`sdk-minimal`、`headless` 为不同 profile；headless 是一次性运行 | 不能假设旧命令参数通用、任意输出为 JSON、停止父进程即停止全部工作 |
| ACP 生命周期 | 官方 ACP 包文档列 initialize、new、list、resume、close、prompt、cancel、update 和 set_config_option | 不能由 resume 推断 shell/浏览器进程恢复，也不能推断幂等 submit |
| ACP 观测边界 | 标准语义事件；同 session prompt 串行；不提供完整历史 replay / session/load 等特定表面 | 不承诺线上的每次供应商重试、逐调用 Token/账单或完整证据获取 |
| SDK | JSON-RPC stdio，session.event/status；prompt 接受与后续 idle/结果不同 | idle 不等于 AgentFlow 任务/里程碑完成 |
| SDK 恢复 | Python resume_session 恢复持久化历史，不隐式提交新输入 | 不恢复外部 shell/browser 进程，不可将 start_session 当 persisted restore |
| 模型配置 | 官方指南提供供应商/自定义 API 配置；不同协议需正确选择 | 不等于任意供应商能直接路由 AgentFlow 网关或实现全量成本封顶 |
| 隔离与权限 | SDK 指定独立 dsh_home/workspace；审批回调可由客户端接收 | AgentFlow 的 OS 安全隔离、外传限制和硬预算仍须验证 |

入口依据：[CLI 官方 README](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md)。该页读取于查询日，属于移动分支资料，Phase 2 必须与实际安装的 CLI 对齐。

ACP 依据：[固定 ACP profile](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/bundle/acp-app/README.md)、[固定 ACP 协议契约](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/README.md)。本项目没有调用这些接口；Adapter 中所有 H-D 均指文档核查。

SDK 依据：[固定 SDK server 契约](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/sdk/server/README.md)、[固定 Python SDK README](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/python/sdk/README.md)。仅引用必要生命周期事实，具体 SDK 错误/取消行为需针对版本复核。

产品/配置背景：[官方入口](https://www.deepseek.com/harness/en/)、[快速开始](https://deepseek-harness.github.io/deepseek-harness/en/guide/quickstart)、[模型配置](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers)、[架构](https://deepseek-harness.github.io/deepseek-harness/en/reference/)、[Python 指南](https://deepseek-harness.github.io/deepseek-harness/en/guide/python-sdk)。这些网页不是固定发布包的 conformance 结果。

另查看了 [Token Meter](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/token-meter) 与 [Session Telemetry](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/session-telemetry) 官方资料用于发现候选计量点；本阶段没有验证这些内部能力能否通过外部接口完整取得，故不作为 AgentFlow 已具备遥测的依据。

## 协议与基础设施依据

| 来源 | 核查内容 | 对架构的影响 |
| --- | --- | --- |
| [ACP v1 初始化](https://agentclientprotocol.com/protocol/v1/initialization) | 协议协商和显式能力声明，缺失能力不能假设支持 | Adapter 按握手逐项放行 |
| [ACP 协议导航](https://agentclientprotocol.com/protocol/initialization) | 查询日官网将 v1 标为 Latest、v2 标为 Draft | 首个集成不按 v2 草案误用字段；未来通过显式协商升级 |
| [MCP 2025-11-25 架构](https://modelcontextprotocol.io/specification/2025-11-25/architecture) | host/client/server 分工和能力协商 | 选定日期的参考规范，不能当通用 Agent 生命周期协议 |
| [SQLite WAL](https://www.sqlite.org/wal.html) | 读写并发、单写者和同机约束 | 短事务、busy 处理、本地盘、备份策略 |
| [PostgreSQL 锁](https://www.postgresql.org/docs/current/explicit-locking.html) | 数据并发控制能力 | 后续多 worker/多机候选，而非首版必需 |
| [Node 子进程](https://nodejs.org/api/child_process.html) | spawn/异步进程，Windows 行为差异 | 核心运行时评估，不能当进程树取消已验证 |
| [Python asyncio 子进程](https://docs.python.org/3/library/asyncio-subprocess.html) | 异步启动与 Windows 条件 | Python 可行但仍需平台验证 |
| [MIT 文本](https://choosealicense.com/licenses/mit/) / [Apache-2.0 文本](https://www.apache.org/licenses/LICENSE-2.0) | 许可条件与专利条款差异 | 只建议、不擅自选择最终 LICENSE |

## 事实、推论与待验证项

- **已核查事实**：上表官方材料中列出的入口、会话方法、声明限制、源码包版本。
- **架构推论**：ACP 可作为首选生命周期运输，但单靠其语义事件不满足本项目对完整费用/真实调用的证明要求；因此必须验证受控出口或等效计量。该结论是 AgentFlow 需求与接口范围比较，不是官方对本产品的保证。
- **待运行验证**：实际发行版本、ACP/SDK 取消树、断线恢复、UNKNOWN submit 对账、子 Agent/摘要请求计量、模型网关兼容、OS 网络隔离、Windows 打包、日志脱敏、真实成本上界。
- **明确未实现**：全部 AgentFlow 模块和 Adapter；Codex/OpenCode/TRAE/WorkBuddy 未做逐平台接入能力确认，矩阵保留 UNKNOWN。

一次递归仓库树读取曾返回连接关闭，未作为“已检查全部源码”的依据；猜测的 `packages/sdk/sdk/README.md` 返回 404，未作来源。实际分析使用上面成功读取的明确路径。没有因此假设任何不存在的接口。
