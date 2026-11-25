# Agent Adapter 接入契约（设计版本 0.1）

## 协议与边界

本文的 ACP 指 **Agent Client Protocol**；必须校验协议标识和版本，不能仅凭同名缩写选择实现。SDK/API、ACP、CLI、MCP 是运输或能力暴露方式，不能直接等同于平台具备完整生命周期。

Core 只依赖 AgentFlow 契约；Adapter 作为可独立发布包引用该契约。通过 manifest 注册 adapter_id、contract_version、upstream_version_range、transport、capabilities、配置 schema、权限及支持平台。不得从 Harness 内部导入 Core 业务逻辑；必要的薄平台插件仅转译遥测/协议，不保存计划状态。

所有方法返回统一结果 envelope：request_id、outcome（OK/UNSUPPORTED/REJECTED/RETRYABLE/UNKNOWN）、native_code、retry_after、evidence_refs。UNKNOWN 表示外部操作可能成功，不能当失败自动重试。敏感 native payload 先脱敏再保存。

## 方法契约

下表是语言中立的接口设计，不是已实现 SDK。

| 方法 | 必需输入 | 返回/语义 |
| --- | --- | --- |
| describeCapabilities | adapter/upstream/config digest | 逐项能力、限制、证据、最近探测时间 |
| createSession | project/run/mode、role、workspace/home、model_profile、policy、context manifest、idempotency_key | session handle、实际模型/配置、能力快照；不得静默选默认模型 |
| configureSession | session、advertised options、expected_config_revision | 实际配置 revision；不支持则 UNSUPPORTED，忙时拒绝或等待安全边界 |
| submitTask | session、task/revision、plan_version、attempt_id、epoch/fence、dispatch_key、spec/context refs、deadline、budget reservation | accepted receipt + external_execution_id；回执不代表成果完成 |
| streamEvents | session/execution、after_cursor（可空） | 归一事件流及 cursor/replay 语义；不支持重放必须声明 |
| getResult | execution、expected_attempt | native finish reason、output/evidence manifest、completion claim；不会返回 Task COMPLETED |
| cancelTask | execution、operation_id、reason、grace_deadline | requested/confirmed/unsupported/unknown；必须区分取消请求与静止确认 |
| resumeTask | persisted session/execution、checkpoint、new control identity | 能恢复的具体级别及实际状态；不能隐式重跑用户输入 |
| getStatus | session/execution | process/connection/activity health、最后观测、来源可靠性；未知不能填 idle |
| collectEvidence | execution、kinds、snapshot | 可核对日志/成果/调用引用与完整性；缺项逐一列出 |
| closeSession | session、grace_deadline | 停止本会话及被其拥有的子执行，确认持久化与资源释放 |

submit 前持久化 intent；映射关系由 Adapter 保存到受控本地存储。每个 attempt 推荐独立 session；同一 session 不并发多个 AgentFlow task。即使平台允许排队也不能混淆 prompt 和成果归属。

## 能力不是布尔值

Capability = `support(native/emulated/unsupported/unknown) + verification(documented/source_checked/runtime_verified) + constraints + version + checked_at`。

必须声明：session_create、model_select、structured_events、event_replay、result_read、cancel_request、quiescent_cancel、resume_session、resume_execution、execution_query、evidence_read、usage_metering、budget_enforcement、idempotent_submit、permission_callback、workspace_isolation、child_attribution。

`resume_session` 只恢复对话，不自动等于 shell/浏览器/外部进程恢复；`usage_metering` 也不等于可事前硬限费。事件中的 context usage 不自动等于精确账单 Token。

## 平台能力矩阵

下表是 Phase 0 研究快照。H-D 表示官方文档/固定提交确认、尚未本地执行。? 表示待验证；— 表示所选协议官方明确不支持。Phase 2A 已实现 DSH ACP 协议客户端和独立 Fake Peer；真实运行仍未验证，最新能力见 [实现](AGENT_ADAPTER_IMPLEMENTATION.md) 和 [DSH 研究](DEEPSEEK_HARNESS_ADAPTER.md)。

| 平台/入口 | 会话/提交 | 模型选择 | 事件/结果 | 取消 | 恢复 | 独立查询/重放 | 证据/计费 | 当前决策 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Harness ACP v1 | H-D | H-D，advertised config | H-D，语义更新/stop reason | H-D；cancel 与 close 边界不同 | H-D，session/resume | list H-D；历史 replay —；独立 execution query ? | 工具更新 H-D；完整调用/账单 ? | 首选生命周期入口，需补计量 |
| Harness SDK JSON-RPC | H-D | H-D，初始化/恢复配置需核验 | H-D，session.event/status | 官方提供控制路径，具体确认语义需 smoke | H-D，会话历史恢复 | 历史不作为新通知重放；execution query ? | 本地日志可检查；端到端用量/出口强制 ? | ACP 无法满足遥测时比较 |
| Harness headless CLI | H-D，一次性运行 | profile/config，具体 flags 待验 | 最终文本 H-D，完整结构流 ? | 进程终止可模拟，静止需 OS 核验 | ? | ? | 日志/文件采集需核验 | 降级实验，不直接允许运行无人值守模式 |
| Codex | ? | ? | ? | ? | ? | ? | ? | 后续专项官方研究及 conformance |
| OpenCode | ? | ? | ? | ? | ? | ? | ? | 后续适配，不能由支持 ACP 推断全部能力 |
| TRAE | ? | ? | ? | ? | ? | ? | ? | 后续验证授权与无头入口 |
| WorkBuddy | ? | ? | ? | ? | ? | ? | ? | 后续验证 SDK/协议及商用限制 |

Harness 依据及固定提交见 [研究记录](RESEARCH_SOURCES.md)。矩阵不是对未来平台能力的否定；目前未执行这些平台的接入测试。

## 接入方式比较与降级

| 方式 | 适用 | 风险/缺口 | 降级原则 |
| --- | --- | --- | --- |
| ACP | 标准会话、工具语义、配置、权限与取消 | 实现差异；用量、历史重放和 execution query 未必存在 | 握手按能力；不扩展私有字段冒充标准 |
| SDK/API | 官方更完整事件与控制 | 版本绑定、发布渠道与运行时不同步 | 锁版本，用 Adapter 吸收差异，不绕过核心状态 |
| CLI | 无 SDK 时隔离进程接入 | 文本脆弱、Windows 信号/进程树、交互阻塞 | 优先结构格式；解析失败 UNKNOWN；禁任意拼 shell 字符串 |
| MCP | 明确暴露 task/status/cancel 工具的服务 | MCP 本身没有统一长任务/研发验收保证 | 仅工具契约逐项映射；没有 status/cancel 就声明缺失 |

MCP 的角色和能力协商依据 [官方架构](https://modelcontextprotocol.io/specification/2025-11-25/architecture)。不能因为 Agent 能调用 MCP，就认定它可被 MCP 完整遥控。

缺少模型选择：仅可运行用户批准的固定模型，不能静默替换。缺少 replay：本地 Inbox 收到即持久化，断连后取结果/日志核对；缺少 execution query 且 submit 不幂等：UNKNOWN 后人工核对，禁止自动重派。缺少取消：隔离工作区和网络，无法隔离则拒绝 Night Dev。缺少精确费用：UNKNOWN 保留预算；不能执行硬预算无人值守任务，除非供应商独立额度和出口控制已验证。

## 接入放行条件

Phase 2 必须在临时项目中验证：握手与版本、实际模型、路径含空格的 Windows 工作区、任务接受/完成关联、事件断线、取消及子进程树、会话恢复、进程崩溃、重复 submit、晚到回执、日志脱敏、真实模型请求与总预算。只能将实际通过项升级为 runtime_verified。

插件注册须校验契约版本；不兼容拒绝加载。非信任第三方 Adapter 默认独立进程、有限 IPC/路径/网络授权。conformance 公开给第三方开发者，核心故障测试不依赖 Harness。
