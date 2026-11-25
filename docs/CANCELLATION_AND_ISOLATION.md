# Cancellation 与 Isolation

取消状态独立保存：CANCEL_REQUESTED、CANCEL_ACKNOWLEDGED、CANCEL_CONFIRMED、CANCEL_UNKNOWN、CANCEL_FAILED。DSH ACP 没有 cancel ACK，因此不会凭本地发送通知生成 CANCEL_ACKNOWLEDGED；该状态保留给未来有明确确认的协议。

## 流程

先校验 Task/Attempt 的当前计划与 generation，保存 AGENT_CANCEL Operation 和取消意图，再通过统一 Adapter 发送 session/cancel。通知本身没有响应。等待原 prompt 的 cancelled 响应后才能记录 CANCEL_CONFIRMED；超时为 CANCEL_UNKNOWN；已返回其他 stop reason 时记 CANCEL_FAILED，含义是未获得该取消的终结确认。

取消超时不释放原付费预留，不声称 Agent 已停止。reconcileCancellation 可用晚到的关联 prompt 响应核对；没有依据且无独立取消查询时进入原 Operation MANUAL_REVIEW，并保留 CANCEL_UNKNOWN。后来获得依据可再次显式核对，不重发通知冒充查询。

成功 session/close 是本阶段协议级静止依据，随后原 AttemptService.isolate 将 Attempt INTERRUPTED、Task PAUSED。这里取消的是执行尝试，业务 Task 未必终止；后续明确恢复创建新 Attempt。业务级 Task CANCELLED 仍使用原终态语义。

## 未确认停止时的新 Attempt

必须先经过独立 IsolationAuthority；它必须实际确认进程树停止、沙箱权限撤销或经授权的隔离工作区策略。只发送 cancel、kill 本地连接、撤一个逻辑 ID 都不足以伪造该证明。没有 authority 确认时拒绝继续。

本阶段只有明确标为测试的 Fake workspace quarantine authority，未实现真实 OS 限权。它验证 Core 在确认隔离事实后是否正确推进新 generation，不证明真实 Agent 已被 OS 沙箱隔离。未确认停止的旧 workspace alias 被禁用于新 Session，测试使用另一个 workspace。

旧回执/Evidence 永远写旧 dispatch/Attempt；head/generation/plan/epoch 和 CAS/Gate 阻止其提交新成果。晚到旧结果及费用保留，不能写成新 Attempt 的真实调用或成果。取消与完成、计划切换、晚到确认竞争均通过实际 SQLite/协议测试；计划切换前仍遵守原隔离守卫。

DSH 取消、子 Agent 和外部进程树的真实语义仍需后续安装验证。协议关闭依据不能被宣传为已经完成真实 OS 安全验收。
