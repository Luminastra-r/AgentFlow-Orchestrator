# Phase 02A 验收报告

PHASE：02A

STATUS：PARTIAL

日期：2026-11-03（Asia/Shanghai）。统一控制面、实际 ACP 协议代码、Core 集成和 Fake 测试已交付；原生任务查询/幂等提交/任意 preset/计费 Usage 等官方能力缺口明确保留。没有把模拟代码包装成完整 DSH 支持，也没有将禁止进行的真实安装运行测试报告为通过。

## BASELINE

开发前 npm run build、typecheck、test 通过，原 **429/429** 基线通过。最终逐项核对原 429 个测试名称全部存在且通过，原用例未删除或跳过。本阶段新增 40 项集成测试，总计 **469/469**。

核查了既有架构/ADR/阶段报告、Adapter/Gateway/Attempt/Operation/Evidence/Incident 设计，以及 Core、Event Engine、SQLite 事务与 Migration。没有重建既有 Task 状态机、预算或事件引擎，没有初始化 Git、安装 DSH、增加平台 SDK 依赖或修改用户 DSH 配置。

## OFFICIAL_RESEARCH

重新查询官方 master 并研究固定 commit **ce7073d51254c26cd63b22a60835b8f948deb447**（2026-10-29T16:13:15Z）。源码元数据版本 **0.2.2-alpha.2**，ACP SDK 依赖 **1.4.0**；这些不等于已验证的最新发行安装包。ACP agentInfo.version 的 0.0.1 也不是完整源码 commit 的运行时证明。

采用官方 ACP v1 NDJSON/JSON-RPC stdio。官方 SDK/server 与 CLI 作为比较对象；未发现足以将 MCP 宣称为统一外部任务控制入口的依据。研究链接、能力矩阵和源码位置见 [DEEPSEEK_HARNESS_ADAPTER](DEEPSEEK_HARNESS_ADAPTER.md)。原始阅读快照及来源在 `.test-data/phase02a/official-research.json`，来源 hash 收录于 verification.json。

关键源码事实：

- newSession 明确没有任意 preset composition。
- prompt 响应直到执行区间结束才返回；没有单独 native task ID/立即提交 ACK。
- cancel 是通知；close 成功才表示对应 scope 已按协议关闭。关闭不删除持久化对话历史。
- resume 恢复非活动历史，不回放原事件或自动重发 prompt，不恢复外部 shell 进程。
- usage_update 是 context used/size；不是账单 Token。end_turn 也不能单独证明业务成功。

## ADAPTER_CONTRACT

新增统一 AgentAdapter，覆盖 initialize/describeCapabilities、create/get/resume/close/getSessionStatus、submitTask/getTaskStatus/getTaskResult/streamTaskEvents/cancelTask/dispose。严格类型包含提交、结果、绑定、Profile、Session、取消、Observation 与持久化记录。

区分 Project、Task、Attempt、Operation、内部/原生 Session 和本地 dispatch。DSH 缺少原生 task ID 时 externalTaskId=null，不把本地 UUID 或 RPC ID冒充平台任务 ID。getTaskStatus/getTaskResult 明确只返回本地观察/缓存；Core 已收结果另有持久记录，不声称独立远端查询。

## CAPABILITY_DISCOVERY

能力按 SUPPORTED / UNSUPPORTED / UNKNOWN / PARTIAL、schema version、来源、证据链接、限制和 runtimeVerified 表示。初始化失败、缺声明、版本不匹配、不支持的必需能力均拒绝。

DSH：会话创建、prompt 和标准事件有官方支持；resume/close 同时核对握手广告；任务查询、结果、取消、模型选择、成果/日志和核对为 PARTIAL；任意 preset、原生 prompt 幂等、历史 replay、计费 Usage 在所选表面不支持。真实 OS 隔离、实际 runtime Profile/发行包行为仍 UNKNOWN。全部 DSH 能力 runtimeVerified=false，Fake 通过不会升级它。

详细清单见 [AGENT_CAPABILITY_MODEL](AGENT_CAPABILITY_MODEL.md)。

## SESSION_MANAGEMENT

持久化 Session intent、外部身份、project/profile/workspace alias、connectionEpoch、能力和实际配置快照。先校验权限/并发并提交意图，再事务外 RPC。相同创建 key 不重复创建；未知创建响应不按 cwd 猜归属。

支持创建/本地查询、断连后的标准 resume、关闭后持久对话 resume、正常关闭及不支持/未知关闭。恢复递增 epoch、检查并发与未解决的 prompt；不会将历史恢复包装成在途任务恢复。每 Attempt 保守使用独立 Session。

## TASK_DISPATCH

所有提交绑定 project/task/attempt/operation/planVersion/generation/key，事务内复核当前 head/epoch 和 Session 控制代际。AGENT_DISPATCH 仍经原 OperationService，必要费用经原 BudgetService 预留。

实际 prompt、重复调用拒绝、超时、外部接受后丢失响应、断连、错误响应和非法终结响应均有协议测试。DSH 没有立即接收 ACK，因此业务 Task 不会仅因本地写出 prompt 就变 RUNNING；通常需等关联 prompt 终结后确认 dispatch 事实，再处理验收。这是所选接口的限制，不用模拟 ACK 掩盖。

模型只选择 configOptions 广告的 opaque 值并核对设置回执；不支持值拒绝。runtimeProfile 是部署标识，本阶段不声称已启动同名 DSH Profile；非空 agentPreset 明确不支持。Planner/Reviewer 直接模型 API 没有混入此 Adapter。

## EVENT_NORMALIZATION

支持要求的 13 种规范类型。原始脱敏 Evidence、归一 receipt 和 Outbox 原子写入。DSH 没有稳定事件 ID/全局 sequence，native 字段保持 null；本地 receive identity 和唯一约束处理重放，绝不用时间戳冒充原生唯一 ID。

该原子性指数据库元数据；原始文件先持久化再引用，沿用 1C 保守策略，崩溃可留下孤立文件，不宣称文件系统与 SQLite 之间存在分布式事务。

检测本地序号缺口、工具更新逆序、旧 epoch；保留异常原文与诊断。消息 ID 不能作为 chunk ID，远端重复消息可能无法安全识别，因此保留，不宣称跨连接 exactly-once。重复通知/响应不重复完成业务 Task。

原 EventEngine/Inbox 消费后创建持久 observation work。AgentWorker 自动唤醒、采集和调用原 Gate；自动集成测试将扫描设为 60 秒仍可及时完成，没有手动 pump。Core host 实际退出后本地已收事件/映射保留；远端缺失部分不伪造 replay。

大段原文存 Evidence，数据库只存有界摘要/指纹。Adapter 保留当前连接内完整结果；Core 正文最多 3500 字符并标 contentTruncated，完整已收消息可追溯 rawEvidenceIds。默认省略原始用户消息正文；成果引用单独校验，不靠摘要补齐。

## CANCELLATION

持久化 REQUESTED、ACKNOWLEDGED、CONFIRMED、UNKNOWN、FAILED 语义；DSH 无 ACK 时不生成 ACKNOWLEDGED。通知后等待原 prompt 的 cancelled 响应，超时保持 UNKNOWN；其他终结结果不冒充取消成功。

取消未知的显式 reconciliation 可由晚到响应确认；完全缺少依据时进入原 Operation MANUAL_REVIEW，保持预算和不确定性。取消与完成、计划切换、旧结果、晚到确认均经实际协议/SQLite 测试。

成功 close 或独立 IsolationAuthority 确认后，复用原 AttemptService.isolate：Attempt INTERRUPTED，业务 Task PAUSED，为明确恢复的新 Attempt 留出路径。没有证据不得宣称静止。测试 authority 只验证 Core 的隔离事实消费机制，不等于已开发真实 OS sandbox；未确认停止的旧 alias 不供新 Session 使用，新执行换 workspace。

## DSH_ADAPTER

实际代码位于 `src/infrastructure/adapters/deepseek-harness/`：标准握手、new/resume/close、set_config_option、prompt、update、cancel、双向客户端请求拒绝与断连处理，均经过真实 stdio 子进程边界。它是实际协议实现，不是只有 Fake 返回对象。

未实现或无法支持：原生独立 task/status/result query、服务端幂等 key、任意 preset 选择、完整历史 replay、真实 billable usage/成本、真实 DSH 安装/取消树/权限和运行配置验收。SDK 不是静默降级入口，没有另行虚构 DSH 扩展方法。

## FAKE_DSH

独立 Fake ACP Peer 不导入 Adapter/Core，通过同样的标准方法/通知工作，支持会话持久历史、模型广告、正常/异常提交、丢失/超时、事件重复/逆序/断连、取消各故障、成果缺失/坏 hash/越权和不可用计费数据。

完整正常链及“取消超时→独立隔离→新 Attempt→旧结果返回”均通过。Fake 中取消不支持表现为忽略无响应通知，客户端不能与丢失区分，因此 UNKNOWN；没有为测试方便制造非标准不支持 ACK。真实 DSH 是否同样运行未验证。

测试/复现详见 [FAKE_DSH_TESTING](FAKE_DSH_TESTING.md)。

## CORE_INTEGRATION

复用 Attempt、Operation、ExecutionContract、Evidence、Gate、UNKNOWN reconciliation、Budget、Event Engine 和 Fencing。Adapter 不直接改 Task，新增的 dispatch 只有传输事实，不是第二套业务任务状态。

本地契约可凭真实采集 JSON 文件、源文件 hash、输入输出 manifest 和关闭依据通过；自报/错误文件不能完成。要求模型调用/自动检查的任务仍必须满足原契约，没有拿 ACP 消息或模拟 context usage 冒充 MODEL_INVOCATION/MODEL_USAGE/TEST_REPORT。

付费 Agent 调度先预留；没有真实 Usage 时 actualCost=null、不释放。Core host 接收活动事件后 exit 61 的测试恢复为 UNKNOWN/BLOCKED，保留 180 单位预留，不允许非幂等盲发。没有声称测量真实模型 Token 或费用。

## SECURITY

已验证：Profile 严格 schema 拒绝明文密钥字段；事件文件与数据库 payload 同时脱敏；workspace alias + 项目授权 + 明确 cwd 披露；文件 URI/路径/链接/大小/hash 校验；禁止外部文件写入；绝对可执行文件 + 参数数组 + shell=false + windowsHide；不继承供应商凭据；取消客户端 permission、拒绝未广告 filesystem/terminal RPC。

限制：默认 frame 1 MiB、32 在途 RPC；任务消息 1 MiB、256 引用、2048 事件/8 MiB payload；Artifact 1 MiB；Profile 控制并发与请求/取消时限。超限/非法终结结果保留 UNKNOWN，不报告成功。

真实 OS 进程树、文件/网络出口隔离、DSH 原生工具权限和任意本地恶意用户防护 **未验证**。库/registry/recorder/authority 是受信控制面，不是远程认证服务；路径校验和拒绝客户端 RPC 不能替代原生 Agent 的 OS 沙箱。此安全边界计入 PARTIAL。

## TESTS

最终验证：

| 检查 | 结果 |
| --- | --- |
| npm run build | PASS |
| npm run typecheck | PASS |
| npm test | 469 total / 469 pass / 0 fail / 0 skipped |
| 原 1C 测试保留 | 429 个名称全部存在且通过 |
| 新测试 | 40：Adapter 19，取消 7，安全/故障/迁移 14 |
| 真实 DSH / LLM | 未安装、未连接、未调用 |

环境仍为 Windows x64、Node v24.22.1、TypeScript 5.9.3、SQLite 3.53.4。无新增依赖，未声称运行不存在的 lint。原 30 文件 A–E 六项故障测试继续通过。

验证产物在 `.test-data/phase02a/`：build.log、typecheck.log、tests.log、official-research.json、verification.json。均为本地忽略产物，数据库/证据夹具保留临时目录供核查。

## MIGRATIONS

仅新增 **004 agent-adapters**：agent_profiles、agent_sessions、agent_dispatches、agent_cancellations、agent_event_receipts；含唯一/FK/身份不可变/epoch/历史保留约束。

```text
001 90df67b6e593d5ad175320a94182e8770f293fad0f69f445ca2e2043293adb31
002 8890d02279ac1fcf56b8acc9ef9a6aa6be78640ddb2e4fc1eef2627de5a742fe
003 340ca904545832b7366c66704216bd3a063eeb119905056576947d912802b5df
004 c45b8da1f495e73d36f6d3c75f6566d07360756191a08a86f72e4506e935e171
```

001–003 checksum 与 1C 保持一致。现有 data/agentflow.db 和 data/phase-1a-smoke.db 均由 3 原地升级至 4，30 张原表所有行 hash 不变；integrity_check=ok，foreign_key_check 无错误。另有独立真实 1C 库升级测试。未删除、重置或重建用户数据库。

## ARCHITECTURE_CHANGES

[ADR 0007](DECISIONS/0007-agent-adapter-acp.md) 记录全部调整：统一 AgentAdapter/OperationAdapter 分层；Profile/Session/传输事实；标准 ACP 和能力降级；raw/normalized/Outbox 原子性；同步 Inbox + 事务外 AgentWorker；无原生 ID 的去重局限；取消未知和独立隔离信任边界。

新增 domain/agents、application/agents、ports/agent-*、infrastructure/adapters、SqliteAgentStore 和 Migration 004。Core 仅增加受原 consumer context 保护的 enqueueAgentObservation；复用原 Task 服务。Evidence 脱敏补充常见 header/token 字段和 rawInput；旧 429 测试通过。

保留平铺 TypeScript 工程，不引入无必要的 Monorepo。CLI 新增五项只读诊断命令，现有 Worker 可消费 Agent 元数据；完整执行宿主显式装配 AgentWorker。没有 Web、MCP Server、其他平台 Adapter 或四角色智能 Agent。

## UNRESOLVED

1. 官方所选 ACP 没有独立任务 query、prompt 幂等、完整历史 replay 或 billable usage；无依据时必须 UNKNOWN/人工处理。
2. 任意 Agent preset 不支持；runtimeProfile 实际加载、DSH 发行包兼容和 profile 级模型/权限隔离未实测。
3. 真实 DSH 取消树、网络/文件强隔离和凭据出口未实现/验证；Fake authority 不能承担生产隔离。
4. 不提供语义质量审核、真实测试/Git/二进制截图采集或真实模型费用结算。
5. 同步短事务、未分页列表和原始 Evidence 保留/孤立文件清理仍沿用既有规模边界。无原生事件 ID 的远端消息重复无法普遍无损去重。

这些缺口均明确记录，未用更多 Fake 代码覆盖成真实平台 PASS。没有剩余的授权范围内安装/付费测试等待执行，本阶段明确禁止这些动作。

## NEXT_PHASE

Phase 2B 建议做独立 Model Gateway：模型/供应商配置、角色路由、调用端口和生命周期、可解释的计费桶/缓存映射、原 1C 预算预留/结算/UNKNOWN、Agent 与直接调用的归属去重。先用 Fake Provider 验证，不提前实现 PM/Planner/Reviewer 或真实计量。

真实 DSH 安装、运行 Profile、取消与沙箱、供应商 Usage/费用和小额真实请求留到后续统一集成并另获明确授权。

## 八项明确回答

| 问题 | 结论 |
| --- | --- |
| 1. 已具备统一控制外部 Agent 的接口？ | 是，严格 AgentAdapter、Registry、Profile 与 Core 桥接已实现 |
| 2. 可通过 Adapter 创建、恢复和关闭 Session？ | 是，实际 ACP 协议代码经 Fake Peer 验证；真实 DSH 未运行 |
| 3. 可提交任务并接收执行事件？ | 是，真实 stdio 协议路径与原 EventEngine 闭环通过；无独立远端任务 query |
| 4. 区分自报与实际完成？ | 是，completion claim 必须经过授权文件/hash/映射/检查/费用和 Gate |
| 5. 正确处理取消超时和旧结果？ | Core/Fake 测试通过；未知不释放预留，独立隔离后新 generation；真实 OS 行为待验 |
| 6. 是实际 DSH 协议代码还是只有 Fake？ | 有实际标准 ACP 客户端，Fake 是独立进程测试对端，不伪造私有接口 |
| 7. 哪些已官方验证、哪些待安装？ | 标准生命周期/配置/事件由固定文档和源码确认；真实发行包、profile、安全、计量等仍待安装验证，能力矩阵已逐项列明 |
| 8. 仍无真实 DSH/LLM 连接？ | 是，没有安装/连接 DSH，没有调用真实 DeepSeek/GPT/其他 LLM，也没有修改现有 DSH 配置 |
