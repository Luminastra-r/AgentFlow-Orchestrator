# DeepSeek Harness Adapter：研究与实现边界

研究日期：2026-11-03。通过官方仓库重新查询 master，并读取固定提交文档/源码；未安装、启动或连接真实 DSH，没有修改用户现有 DSH 配置。

## 精确研究基线

- Commit：[ce7073d51254c26cd63b22a60835b8f948deb447](https://github.com/deepseek-ai/deepseek-harness/commit/ce7073d51254c26cd63b22a60835b8f948deb447)，提交时间 2026-10-29T16:13:15Z。
- 源码 package version：**0.2.2-alpha.2**，不等于已核对的安装包或稳定发行版。[根元数据](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/package.json)
- ACP 包依赖 SDK **1.4.0**。[ACP package.json](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/package.json)
- ACP initialize 的 agentInfo.version 在源码中为 0.0.1，不能用它证明进程来自上述完整 commit。[入口源码](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/src/index.ts)

离线研究快照在本地忽略目录 `.test-data/phase02a/official-research.json`；这些是阅读证据，不是安装的运行时或项目依赖。

## 入口选择

| 入口 | 官方依据与结论 |
| --- | --- |
| ACP v1 | 首选；标准会话、配置、prompt、语义通知、cancel/close，NDJSON stdio。实现此接口，按能力降级 |
| 官方 SDK/插件 | SDK server 同样提供 stdio JSON-RPC、会话事件/状态；存在但更依赖 DSH 特定协议，不由其存在推断完整账单或独立任务核对 |
| CLI | 唯一应用 launcher，`dsh --profile acp` 启动标准服务；不解析交互终端或假定 headless 输出具有完整事件 |
| MCP | ACP 允许挂载 MCP 服务供 Agent 使用；未确认 DSH 对外提供统一 MCP task/status/cancel 控制服务器，因此控制用途 UNKNOWN |
| 其他 IPC | 本次确认上述 ACP/SDK stdio；其他控制入口不猜测，保持 UNKNOWN |

依据：[ACP 应用](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/bundle/acp-app/README.md)、[SDK server](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/sdk/server/README.md)、[CLI](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/apps/cli/README.md)。标准握手/流程依据 [ACP 初始化](https://agentclientprotocol.com/protocol/v1/initialization)、[Session](https://agentclientprotocol.com/protocol/v1/session-setup)、[Prompt](https://agentclientprotocol.com/protocol/v1/prompt-turn)。

## 逐项核查

| 能力 | 状态 | 官方接口与实际边界 |
| --- | --- | --- |
| 外部创建会话 | SUPPORTED | initialize + session/new；验证绝对 cwd，返回 Session ID/configOptions |
| 指定 Agent 预设 | UNSUPPORTED | newSession 源码明确无 preset composition；不发送虚构 preset 参数 |
| 指定模型 | PARTIAL | advertised session/set_config_option；精确选择广告值并核对响应 |
| 程序化任务提交 | SUPPORTED | session/prompt；一个 Session 同时一个 prompt |
| 实时事件 | SUPPORTED | session/update：消息、工具、配置和上下文占用 |
| 完整结果 | PARTIAL | prompt stopReason 与已送达消息/资源；没有独立完整历史任务结果 endpoint |
| 运行任务查询 | PARTIAL | 本地已观察事实可查；无独立 native task ID/status query |
| 真正取消 | PARTIAL | session/cancel 无 ACK；等待 cancelled prompt 或成功 session/close；OS 行为未实测 |
| 重启恢复 | SUPPORTED / 有限 | session/resume 恢复非活动持久历史；不重放旧通知、不恢复外部进程或丢失 prompt |
| 真实 Token Usage | UNSUPPORTED（所选 ACP 表面） | used/size 是上下文占用，不能成为 MODEL_USAGE_RECORD 或账单 |
| 已发送但未返回的任务核对 | PARTIAL | 可用本地保留的关联响应；完全丢失时无独立 query，UNKNOWN/人工处理 |

接口核查为文档/源码阅读，没有将任何一项升级为真实安装验证。方法矩阵依据 [固定 ACP 契约](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/README.md) 和入口源码；具体限制另由以下代码确认。

## 模型与完成语义

模型只在 live catalog 广告的配置值中选择，值必须作为 opaque string 处理。本快照原生值由 provider/model 组成的 JSON 字符串编码，客户端不自行拼接或猜测。更新作用于 Session，不提供私有 task 级 model 参数；每 Agent 独立 preset/不同 runtime Profile 的实际加载仍需部署验证。[model-control.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/src/model-control.ts)

prompt 响应不是提交即返回的 ACK。stopReason=end_turn 甚至可能来自被阻塞/错误的 turn，故只形成 completion claim。任务自动完成仍必须通过文件、映射、检查、费用与 quiescence 门槛。[session.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/src/session.ts)、[codec.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/src/codec.ts)

语义更新不包含完整 Provider 调用、重试或计费；usage_update 源码取上下文容量和 Token Meter 的当前上下文占用。[updates.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/acp/acp/src/updates.ts)

## 已实现代码

`src/infrastructure/adapters/deepseek-harness/adapter.ts` 和 `stdio-peer.ts` 是实际标准 ACP 协议客户端，不是只返回预置对象的 DSH stub。`initialize`、new/resume/close、set_config_option、prompt、update、cancel 均通过独立进程 NDJSON 收发验证。getTaskStatus/getTaskResult 明确只读本地观测，未虚构远端方法。

本阶段总体集成为 **PARTIAL**：协议代码/Fake 流程已交付，但上述官方能力缺口未消失，真实发行包、协议兼容、取消树、文件权限及出口仍需统一集成验证。传输只接受显式绝对可执行文件和参数数组，不安装、不自动运行 npx、不寻找用户 DSH 配置；当前只在测试中启动 Fake Peer。

## Phase 4A update（2026-11-08）

Phase 4A 已在本机项目隔离目录安装并实际启动 `@deepseek-ai/dsh@0.2.2-rc.1`（参考提交 `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159`），通过 `dsh --profile acp` 完成 `initialize`、`session/new`、`session/list`、`session/resume`、`session/close`。真实协议结果、Capability Matrix、安装隔离方式和证据边界见 [PHASE_4A_DSH_RUNTIME.md](PHASE_4A_DSH_RUNTIME.md)。

新增约束：

- Adapter 的 `transportKind` 默认 `TEST_PEER`；真实运行必须显式声明 `REAL_DSH`，并由宿主用 `probeDshVersion` 核对精确版本。
- 真实传输使用 `agentflow-real-context-v1`，Fake 传输保留 `agentflow-fake-context-v1`；Host Assembly 拒绝交叉使用。
- 真实权限请求由 `session/request_permission` 策略处理，无策略时保持 `cancelled`；未知工具、缺失元数据、越界路径、未列命令和网络/MCP 一律拒绝。
- `usage_update` 只作为上下文占用观测证据，不进入计费结算；真实 Provider 账单状态保持 `UNKNOWN`。
- 真实任务 Canary 需显式 Live Authorization、付费授权和受控工作区；未满足时保持 `REAL_TASK_PENDING`，见 [PHASE_4A_LIVE_CANARY.md](PHASE_4A_LIVE_CANARY.md)。

## Phase 4B update（2026-11-08）

Phase 4B 审计确认：真实 DSH Prompt 的模型请求由 DSH 自己的 `llm-deepseek` transport 发起，**不经过 AgentFlow `ModelGateway`**。因此本阶段不建设第二套 Gateway，而是：

- 用显式 `DSH_PROVIDER_CALL_PATH` Evidence 记录 `gateway: BYPASSED`、DSH retry 归属、不可得的 Provider Request ID 和可能的子模型调用。
- 以独立的 `DshBillingAuthorization` 在 dispatch 事务内执行付费门禁：项目、Provider/Model、opaque 模型值、Credential 路由、Prompt 字节上限、调用席位和外部账户限额必须匹配。
- 支持 API Key（受保护环境变量 + 隔离 patch）与 DSH Account（隔离账户引用 + 人工登录 attestation，仍标记 `ACCOUNT_ATTESTED_UNVERIFIED`）两条路径。
- 模型准入使用真实 ACP `session/new` 配置目录；不使用 Phase 4A 的 `deepseek-v4-flash` 假设，Phase 4B overlay 使用当前内置目录的 `deepseek-flash`。
- ACP `usage_update` 仍只是上下文占用；Provider Usage 只从 DSH 原生 session log 读取为 `DSH_RECORDED`，价格计算为 `ESTIMATED`，不写入 SETTLED Ledger。
- 权限请求与 `tool_call` 更新顺序被显式测试；缺少工具元数据时 fail-closed。

详见 [PHASE_4B_PROVIDER_AND_BILLING.md](PHASE_4B_PROVIDER_AND_BILLING.md)、[PHASE_4B_PERMISSION_AND_CANARY.md](PHASE_4B_PERMISSION_AND_CANARY.md) 和 [ADR 0022](DECISIONS/0022-dsh-provider-call-and-cost-governance.md)。
