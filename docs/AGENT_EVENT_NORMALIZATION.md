# Agent Event Normalization

支持的规范类型：AGENT_SESSION_CREATED、AGENT_TASK_ACCEPTED、AGENT_TASK_STARTED、AGENT_TASK_PROGRESS、AGENT_TASK_COMPLETED、AGENT_TASK_FAILED、AGENT_TASK_CANCELLED、AGENT_TASK_INTERRUPTED、AGENT_MESSAGE_RECEIVED、AGENT_ARTIFACT_CREATED、AGENT_USAGE_REPORTED、AGENT_DISCONNECTED、AGENT_RECONNECTED。

## 映射与来源

Session 事件来自 new/resume 回执；STARTED 仅表示待处理 prompt 期间观察到 Session 活动，payload 明确局限；ACCEPTED 在 prompt 响应实际到达时才记录。COMPLETED 是完成声称；错误响应为 FAILED，cancelled stop reason 为 CANCELLED。断连、非法/不支持更新分别记录断开或异常诊断。

usage_update 保存为上下文占用观察，不能变成计费 Usage。资源引用或任务文本中的 `agentflowArtifacts: [{uri, sha256}]` 可作为成果定位；后者是 AgentFlow 要求的普通任务输出 schema，不是虚构的 DSH RPC 扩展。实际文件由独立授权采集器验证。

消息、工具、config/update 和 prompt 响应保留 sourceMethod、Session/dispatch/epoch、接收序号、原始脱敏 Evidence、内部事件 ID 和时间。原始数据先脱敏再写文件或归一 receipt，不把完整密钥藏进数据库 payload。

大段消息保存在 Evidence 文件中，SQLite 归一记录只存有界元数据/指纹。Adapter 在当前连接内可返回完整已收消息；Core 结果正文最多保存 3500 字符摘录并设置 contentTruncated，完整接收内容通过 rawEvidenceIds 追溯。默认不保存原始 user_message_chunk 正文。无论是否截断，artifact refs 独立校验，不根据摘要猜造文件。

## 去重与顺序

DSH 标准更新没有稳定 event ID 或全局 sequence；messageId 标识消息，不唯一标识每个 chunk。本实现不使用时间戳充当 ID，也不按相同文本指纹删除可能合法的重复 chunk。

本地接收身份为 dispatchId + connectionEpoch + receiveSequence，原子唯一约束；同身份/同内容重放返回原 receipt，冲突被拒。nativeEventId/nativeSequence 保持 null。本地序号连续性、tool_call_update 缺少前置 call、终态回退为 in_progress 等被标 OUT_OF_ORDER；旧连接标 STALE_CONNECTION，不用于推进 Task。

远端重复通知仍可各自保存，业务完成依靠原 Inbox、命令幂等和 Gate 去重。重复 tool/终结响应不会产生多次 Task 完成。这不是对远端丢包/跨连接 exactly-once 的承诺。

## Event Engine 和恢复

capture 同事务保存 raw Evidence 元数据、agent_event_receipts 和 agent.normalized Outbox。EventEngine 原消费者租约/Inbox 消费后同事务写 agent.observation_ready；AgentWorker 再以当前数据库事实处理。同步消费者没有 await、网络或 Repository 权限。

文件采集、Attempt ack、Gate、receipt.processed 在应用事务内提交；文件先 fsync 的原 1C 策略保留。恢复扫描重建持久化事件投递；pump 可重入。断连后本地已收事件可恢复处理，远端未收到部分没有历史 replay，只能依赖保存的终结响应或转 UNKNOWN/人工处理。

传输限制：默认单 frame 1 MiB、最多 32 个在途 RPC；单任务累计消息 1 MiB、最多 256 个资源引用、2048 条归一事件及 8 MiB 事件 payload。超限关闭连接、保留未知，不降级为完成。
