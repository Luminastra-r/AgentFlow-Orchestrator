# AgentFlow Orchestrator

> 一句话：一个跑在你电脑上的“研发流水线调度器”。它自己不写代码，而是安排不同的 AI 模型分工：一个做计划、一个写代码、一个做审查，然后由它负责测试、合并、验收；中途限流或程序中断，也能接着上次继续干。

当前状态：**LOCAL_MVP_PASS**。已用两个不同的真实模型，在同一个项目里完成两个任务，并走到 `READY_FOR_HUMAN_ACCEPTANCE`（等待人工最终确认）。

## 这个项目解决什么问题

让多个 AI Agent 一起完成一个开发任务时，最容易遇到这几件事：

- 跑到一半，模型服务返回 429（请求太频繁）或网络断了，前面的成果就白费了；
- 重跑一次命令，结果又重新规划、重新开发已经完成的任务；
- 测试通过了但没留下证据，后来的人无法确认“真的测过”；
- 一个 Agent 说完成了，另一个 Agent 不知道该从哪里接手。

AgentFlow 把这些“脏活”集中在本机处理：每一步都写进 SQLite 数据库并留下证据，任务失败了可以从断点继续，已经验收通过的工作不会被重做。

## 它是什么，不是什么

**它是：**

- 一个 Node.js 命令行工具 + 一个本地 SQLite 数据库；
- 一个“编排层”：调用外部模型做规划/审查，调用 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/DeepSeek-Harness) 做实际写代码；
- 一套带证据链的开发状态机：计划 → 批准 → 开发 → 测试 → 审查 → 合并 → 验收。

**它不是：**

- 不是新的 Agent，也不替代 DSH；文件读写、搜索、打补丁仍然由 DSH 完成；
- 不是云端 SaaS，不需要服务器，所有数据默认留在你的电脑上；
- 不是一套新的审批系统，只保留一次“批准计划”的人工确认；
- 不是一个装好就能用的通用聊天机器人，使用前需要自备模型 API 凭证和一个 Git 仓库。

## 大致怎么工作

```text
你：描述需求
  │
  ▼
agentflow plan        ← 规划模型拆任务（只做一次）
  │
  ▼
agentflow approve     ← 你人工看一眼，批准这个计划
  │
  ▼
agentflow run         ← 自动循环执行
  ├─ 开发模型（通过 DSH）写代码、跑固定测试
  ├─ 审查模型独立复查（可能要求返工）
  ├─ Git 分支合并与集成检查
  └─ 全部通过后，状态变为 READY_FOR_HUMAN_ACCEPTANCE
  │
  ▼
agentflow status / report   ← 查看进度、证据和消耗
```

如果中途中断，执行 `agentflow resume`；它会从数据库和证据里恢复现场，不会重新规划，也不会重做已验收的任务。

## 快速开始

已在 Windows + Node.js `24.22.1` 上验证。`package.json` 要求 Node `>=24.22.1 <25`（这个版本内置 `node:sqlite`，不需要额外装数据库）。其他操作系统尚未跑过完整测试。

```bash
# 1. 安装依赖、编译、跑测试（共 1234 项）
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test

# 2. 生成配置骨架
npm run agentflow -- init --name my-project --repo /path/to/your/repo

# 3. 编辑生成的 agentflow.config.json，并设置模型密钥
#    例如：export MODELSCOPE_API_KEY=你的密钥

# 4. 生成计划 → 人工批准 → 自动执行
npm run agentflow -- plan
npm run agentflow -- approve
npm run agentflow -- run

# 5. 查看进度与控制
npm run agentflow -- status
npm run agentflow -- pause
npm run agentflow -- resume
npm run agentflow -- stop
npm run agentflow -- report
```

配置文件示例在 `config/models.example.yaml`、`config/dsh-chat-provider.example.json`，示例里**不含真实密钥**；密钥请通过环境变量注入，不要写进配置文件。

> 只想先看看内部机制？可以运行 `npm start -- init './data/agentflow.db'` 和 `npm start -- worker './data/agentflow.db'`。这是早期本地控制面/事件 Worker 的入口，不需要模型密钥。

## 几个关键设计（用大白话说）

| 设计 | 通俗解释 |
|---|---|
| 幂等写入 | 每个写操作都带一个稳定的“身份证号”，重复执行只会返回第一次的结果，不会因为重试产生两条记录。 |
| 限流分级 | 429 分两种：临时突发（等一会儿重试）和额度耗尽（停下来告诉你），不会无脑重发。 |
| 退避重试 | 优先听话使用服务端给的 `Retry-After`；没有就用 1s、2s、4s 递增等待并加随机抖动，避免大家同时重试。 |
| 不盲重发 UNKNOWN | 请求已经发出但结果不明时，绝不假设失败再发一次，避免重复扣费或重复改文件。 |
| 断点续跑 | 任务、尝试、分支、证据都留着；重启后用证据恢复“延期任务”和待审查状态。 |
| 固定测试 + 证据 | 测试用文件字节哈希锁定，通过与否写进证据；验收有新鲜度标记，旧结果不能冒充新结果。 |
| 独立审查 | 审查模型和写代码模型分开，审查可以打回要求修改；本项目真实发生过一次“打回 → 修复 → 通过”。 |

## 目录结构

| 目录 | 作用 |
|---|---|
| `src/domain` | 实体、状态机、依赖图、计划差异；不依赖数据库或平台 SDK。 |
| `src/application` | 命令与查询、执行编排、模型网关、角色与上下文、限流恢复等核心逻辑。 |
| `src/infrastructure` | SQLite 持久化、证据文件存储、Fake Provider。 |
| `src/host` | 命令行入口与运行时装配。 |
| `tests/unit`、`tests/integration` | 单元测试与使用真实 SQLite / 子进程故障注入的集成测试。 |
| `docs` | 各阶段设计、验收报告、架构决策记录（ADR）。 |
| `audit` | 安全与运行边界的审计证据。 |

数据库使用 WAL、外键和短事务；不要把数据库放到网络盘，也不要只复制 `.db` 文件当备份（证据在 `<数据库路径>.evidence` 目录里）。

## 真实验收结果

来自 [完整 E2E 报告](docs/AGENTFLOW_REAL_E2E_REPORT.md)：

| 项目 | 结果 |
|---|---|
| 参与模型 | Qwen/Qwen3.8-27B（规划/PM/审查）+ Qwen/Qwen3.5-397B-A17B（开发） |
| 同一项目完成的任务 | `implement-journal-posting`、`implement-trial-balance-renderer` |
| 真实模型请求 | 39 次，全部成功；其中 9 次 429 突发限流在请求内恢复 |
| Token 消耗 | 输入 2,209,970 / 输出 561,642 |
| 失败 / 未知操作 | 0 / 0 |
| 全量测试 | 1234 / 1234 通过 |
| 最终状态 | `READY_FOR_HUMAN_ACCEPTANCE`，验收新鲜度 `CURRENT` |

## 已知边界

为了不把“跑通了”说成“什么问题都没有”，这些点明确还没验证：

- `pendingReview`（测试已过、等待续审查）跨 Host 重启的真实触发尚未完整验证；
- QUOTA / DEFERRED 跨重启恢复目前主要由受控测试和单元测试覆盖；
- 报告里的 Builder 出网用量归因会出现 `UNATTRIBUTED`；
- 仅在 Windows + Node 24.22.1 上完成验证，未做生产环境身份认证与部署验证。

## 想深入了解

- [真实双模型 E2E 报告](docs/AGENTFLOW_REAL_E2E_REPORT.md) —— 最终验收与全部数字
- [本地轻量 MVP 报告](docs/AGENTFLOW_LOCAL_MVP_REPORT.md) —— DSH 接入方式与安装步骤
- [架构说明](docs/ARCHITECTURE.md)、[Agent 角色系统](docs/AGENT_ROLE_SYSTEM.md)、[上下文架构](docs/CONTEXT_ARCHITECTURE.md)
- [架构决策记录](docs/DECISIONS) —— 为什么这样设计
- [各阶段验收报告](docs) —— 每个阶段的通过项与遗留项

## 许可证

[MIT](LICENSE)——可以商用、修改、分发，只需保留版权声明和许可证文本。按“原样”提供，不附带担保。
