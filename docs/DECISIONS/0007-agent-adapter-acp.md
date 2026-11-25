# ADR 0007 — Agent Adapter 与受限 ACP 接入

状态：Accepted，2026-11-03；开发前 build/typecheck/test 429/429 通过。

研究固定 DSH commit ce7073d51254c26cd63b22a60835b8f948deb447（源码 0.2.2-alpha.2，ACP SDK 1.4.0）。实现标准 ACP v1 NDJSON/JSON-RPC stdio，优先于 SDK/CLI 文本解析/MCP。只运行独立 Fake ACP Peer，不安装或启动真实 DSH。

官方 ACP 没有任意 preset 选择、独立 task ID/status/result 查询、幂等 prompt 或历史更新重放。session/prompt 的响应直到执行区间结束才返回 stopReason；end_turn 甚至可表示 blocked/error，因此只表示完成声称，不能直接完成业务 Task。session/cancel 是通知，无 ACK；只能等待 cancelled prompt 响应或成功 session/close，超时保持取消未知。usage_update 是上下文占用，不是账单。

统一 AgentAdapter 与 1C OperationAdapter 分层：前者控制 Session/Prompt/事件/取消；桥接器经原 OperationService 保存派发、预算和 UNKNOWN。externalTaskId 无官方依据时为空，本地 dispatch ID 明确是 AgentFlow 身份。状态查询只返回本地观测并标明限制，重启不能通过恢复会话假装恢复已丢失的 prompt。

Migration 004 只追加 Agent Profile、Session、dispatch 映射、取消、事件接收记录。dispatch 状态仅是传输事实，不复制业务 Task 状态机。事件原始脱敏 Evidence、归一记录及 Outbox 原子提交，原 EventEngine 消费者只生成持久化观察工作；事务外协调器采集文件并调用原 Gate。禁止在同步消费者内 await 或执行网络调用，也不向消费者暴露 Repository。

ACP 缺少稳定事件 ID/全局 sequence。使用连接 epoch + 本地接收序号作为本地 Inbox 身份，不声称远端 exactly-once；消息 ID 不是 chunk ID。检查工具生命周期逆序，保留异常/重复原文；只有明确的同一接收身份可去重。断线后恢复本地 Outbox，远端缺失部分标 UNKNOWN，不自动重放 prompt。

项目路径默认不外传。授权 Profile 显式允许 cwd 披露后才建立会话；工作区通过受信 alias 解析。新请求在事务内复核计划/代际，旧事件只归属旧 Attempt。取消未知不得释放预算或宣称停止。启动新 Attempt 前必须另获可信隔离证明；本阶段仅测试注入的隔离 authority，不实现真实 OS sandbox。

进程使用绝对可执行路径、参数数组、shell=false、最小环境和大小/时间/并发限制。客户端拒绝未授权 ACP 客户端文件、终端和权限请求。DSH Adapter 的协议实现与 Fake 验证可交付，真实发行版/安装/安全隔离/计量放行维持 PARTIAL。
