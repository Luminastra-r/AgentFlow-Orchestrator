# AgentFlow Orchestrator

## 在 DeepSeek Harness 会话中使用

在输入框旁选择 **普通开发** 或 **AgentFlow 接管**。填入最终目标，从 DSH 模型目录指定规划模型和开发模型。确认一次计划后，主会话负责规划与审查，最多 3 名原生 Agent Teams 成员并行开发。未启用团队时自动顺序执行。切回普通开发后，只要 DSH 宿主仍在运行，任务就会在独立副本中继续。

- [安装、连接模型与试用](docs/DSH_DESKTOP.md)
- 本地运行 `npm run build` 后，用浏览器打开 `dist/AgentFlow-preview.html` 可试用固定示例，包含暂停、模拟异常、修复和验收。
- 从空目录开始时，插件会为每步准备验收测试。下面的命令行用法适用于自行指定范围和测试的项目。

> 一句话：一个跑在你电脑上的“研发流水线调度器”。它自己不写代码，而是安排不同的 AI 模型分工：一个做计划、一个写代码、一个做审查，然后由它负责测试、合并、验收；中途限流或程序中断，也能接着上次继续干。

桌面端使用 DSH 自身的模型连接。下文命令行流程保留原有的独立配置方式。此前的双模型实测记录属于命令行流程。

## 这个项目解决什么问题

让多个 AI Agent 一起完成一个开发任务时，最容易遇到这几件事：

- 跑到一半，模型服务返回 429（请求太频繁）或网络断了，前面的成果就白费了；
- 重跑一次命令，结果又重新规划、重新开发已经完成的任务；
- 测试通过了但没留下证据，后来的人无法确认“真的测过”；
- 一个 Agent 说完成了，另一个 Agent 不知道该从哪里接手。

AgentFlow 把这些“脏活”集中在本机处理：每一步都写进 SQLite 数据库并留下证据，任务失败了可以从断点继续，已经验收通过的工作不会被重做。

## 它是什么，不是什么

**它是：**

- 一个 DSH 会话插件和配套的 Node.js 命令行工具，任务记录存入本地 SQLite 数据库；
- 一个“编排层”：调用外部模型做规划/审查，调用 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/DeepSeek-Harness) 做实际写代码；
- 一套带证据链的开发状态机：计划 → 批准 → 开发 → 测试 → 审查 → 合并 → 验收。

**它不是：**

- 不是新的 Agent，也不替代 DSH；文件读写、搜索、打补丁仍然由 DSH 完成；
- 任务记录保存在本机，调用模型时会向选定的服务商发送目标、源码片段和任务上下文；
- 不是一套新的审批系统，只保留一次“批准计划”的人工确认；
- 桌面插件使用 DSH 已配置的模型，支持空目录。手工配置的命令行流程使用已有 Git 仓库和独立 API 凭证。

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

> **本次修复后的状态**：在 Windows 11 + Node `v24.14.0` 上，`npm ci --ignore-scripts && npm test` 已能零人工干预跑完（1238 项），并且用真实模型 + 真实 DSH 跑通了 `plan → approve → run → READY_FOR_HUMAN_ACCEPTANCE` 的完整闭环。`v24.14.0` 低于项目声明的最低版本，属于作者未验证过的组合；修复清单与证据见 [docs/INSTALL_ROBUSTNESS_FIXES.md](docs/INSTALL_ROBUSTNESS_FIXES.md)。

### 手工配置命令行任务的条件

| 条件 | 说明 |
|---|---|
| DSH 执行端 | 必须是**能被普通 `node` 启动**的一份 `@deepseek-ai/dsh` CLI：`dsh.entry` 指向 `<install>/node_modules/@deepseek-ai/dsh/lib/bin.js`，`dshHome` 指向独立目录。桌面版 DSH 的代码打包在 `app.asar` 里，普通 node 读不到，不能直接当执行端。 |
| `writablePaths` | 逐个列出**具体文件路径**（例如 `src/math.js`）。 |
| 创建文件 | 新计划会把尚不存在的输出列入 `createPaths`，批准后允许按清单执行 `Add File`。已有文件使用 `Update File`。 |
| `checks[].testPath` | 必须是 `test/` 或 `tests/` 下的 `*.test.js｜ts｜mjs｜cjs` **文件**，且 **check 数量 ≥ 任务数**（每个任务至少要有一个 check）。 |
| provider 凭证 | 各角色从环境变量读 key；**builder 的 `baseUrl` 必须是公网 HTTPS**，本地模型（Ollama/vLLM 等）会被安全边界拒绝。 |
| 风险与预算 | `acceptSharedPrincipalRisk: true` 必须显式打开；付费执行还需要 `billingAttestation`（声明外部账户硬上限），否则 fail-closed。 |
| `run` 的进程环境 | 需要能 spawn 子进程。DSH 沙箱内 `spawn` 会 `EPERM`，`run` 必须在沙箱外执行。 |

```bash
# 1. 安装依赖、编译、跑测试（共 1238 项；不需要任何手工干预）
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

## 本地环境修复记录

首次在本机跑通安装与完整闭环时发现并修掉的问题。每一项都附带回归验证，细节见 [docs/INSTALL_ROBUSTNESS_FIXES.md](docs/INSTALL_ROBUSTNESS_FIXES.md)。

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| A | 仓库缺 `.gitattributes` | Windows 默认 `core.autocrlf=true` 会把按字节校验的 fixture 转成 CRLF，克隆后第一次 `npm test` 必挂 | 标记 `tests/fixtures/** -text` |
| B | `git apply` 会向上发现外层仓库 | `node_modules` 在仓库内，补丁路径被解析到仓库根，6 个文件全部静默跳过 | 改用工作目录 + `--directory` 前缀 |
| C | `spawnSync` 失败被报成「补丁不匹配」 | 排障方向完全错，stderr 还被丢弃 | 分离 spawn 错误与补丁不匹配，并回传 stderr |
| D | `.test-data/` 未创建 | `node --test` 打不开 TAP 目标文件，**0 个测试被执行** | 测试脚本前先 `mkdir` |
| E | `openDatabase` 不建父目录 | `init` 后立刻 `status` 抛裸 `SQLITE_ERROR` | 打开前创建父目录 |
| F | `checks[].testPath` 裸 `readFileSync` | 指向目录/拼错时在 `plan` 中途崩，且不说是哪个配置错了；指到 `test/`、`tests/` 之外则永远无法通过 | 计划期校验：存在、不是目录、且可被固定测试执行器发现 |
| G | 骨架把 `dsh.executable` 硬编码成 `C:\Program Files\nodejs\node.exe` | Node 在别的盘时 `plan`/`run` 报「不是普通文件」的假故障 | 默认改用 `process.execPath` |
| H | 固定测试哈希按原始字节算 | `autocrlf` 下工作区是 LF、worktree 检出是 CRLF，任务永远匹配不到自己的测试文件 | 统一按规范化行尾计算 |
| I | 配置读取不容忍 BOM | 带 UTF-8 BOM 的配置直接 `SyntaxError` | 读取时去掉 BOM |
| J | `production-host` 从不构造 `DshBillingAuthorization` | `agentflow run` 永远发不出第一笔付费 Builder 请求 | 按 overlay 真实事实构造授权；新增 `billingAttestation`，未声明则 fail-closed |
| K | `setModelAdmission` 没有任何调用点 | 模型准入永远停在 `NOT_ADVERTISED`，派发被拒 | 会话报告 model catalog 后立即更新准入 |
| L | 集成分支跨计划复用，仍指向旧 base commit | 新计划的全部任务 worktree 建在旧基线上 | 分支与 `baseCommit` 不一致时重新指向 |
| M | Patch 准入拒绝绝对路径 | 模型常回显绝对路径，改动被整体拒绝、产不出 artifact | 落在工作区内的绝对路径归一化为相对路径 |
| N | 跨 worktree 的文件哈希按原始字节比对 | 正式验收报 `Baseline hash mismatch`，fence 被隔离 | 文本按 LF 规范化后再哈希，二进制原样 |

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
