# Agent Capability 模型

每项包含 name、support、version、evidenceSource、evidence、limitations、runtimeVerified。support 为 SUPPORTED / UNSUPPORTED / UNKNOWN / PARTIAL，不能只用 true/false。capability schema version 与 ACP protocolVersion、DSH 包版本是三个不同版本轴。

来源区分 OFFICIAL_SOURCE、HANDSHAKE、LOCAL_OBSERVATION、LOCAL_POLICY。SUPPORTED 表示明确接口存在，不表示真实运行已验证；本阶段 DSH 的 runtimeVerified 全部为 false，Fake 结果不会修改该值。缺少声明或不兼容能力版本拒绝注册。

## DSH 当前声明

| capability | 状态 | 约束 |
| --- | --- | --- |
| session_creation | SUPPORTED | ACP new，会话工作区须授权 |
| session_resume | 握手决定 SUPPORTED/UNSUPPORTED | 只恢复非活动持久化对话，不重放事件或重启 prompt |
| session_close | 握手决定 SUPPORTED/UNSUPPORTED | 成功响应才有关闭依据，不删除历史 |
| task_submission | SUPPORTED | session/prompt，无原生幂等提交或立即 ACK |
| event_streaming | SUPPORTED | 标准语义更新；非 Provider 原始遥测 |
| task_status_query | PARTIAL | 只返回本地 IN_FLIGHT/SETTLED/UNKNOWN，无独立远端任务接口 |
| task_result_query | PARTIAL | 只读已收到的 prompt 响应与更新缓存/持久记录 |
| task_cancellation | PARTIAL | cancel 是通知；终结响应或 close 才能确认 |
| model_selection | PARTIAL | 只能选择 Session 广告的 opaque config 值；无私有 task model 字段 |
| agent_preset_selection | UNSUPPORTED | 官方 newSession 明确不组成任意 preset |
| usage_reporting | UNSUPPORTED | 指计费 Token；usage_update 仅为 context used/size |
| operation_reconciliation | PARTIAL | 可核对本地保存的关联响应；无远端 task/账单 query |
| artifact_export | PARTIAL | 资源引用/任务输出声明，再由授权运行时读文件；非完整导出 API |
| execution_log_export | PARTIAL | 保存所收到语义事件，不能索取完整历史/Provider 重试轨迹 |
| event_replay | UNSUPPORTED | resume 不回放旧更新 |
| idempotent_submission | UNSUPPORTED | prompt 不支持 AgentFlow key 的服务端去重 |

官方证据与具体源码见 [DSH 研究](DEEPSEEK_HARNESS_ADAPTER.md)。其他真实安装状态、运行时 profile 生效、OS 取消树与出口强制仍 UNKNOWN；不能因 ACP 握手成功推断这些能力存在。

Profile.requiredCapabilities 可接受已明确限制的 PARTIAL，由调用方结合 limitations 决定受控用途；UNKNOWN/UNSUPPORTED 拒绝。它不构成 Night Dev 放行检查：真实硬预算、语义审核和 OS 隔离尚未完成。
