# Agent Session 生命周期

Session 是外部 Agent 的持久化对话及运行 scope。Project、Task、Attempt、Operation、AgentFlow Session ID、原生 Session ID 和本地 dispatch ID 各有独立身份，不共用生命周期。externalTaskId 在 DSH ACP 中缺失，必须为空并注明原因。

## 状态与恢复

CREATING → OPEN；恢复使用 RESUMING → OPEN；关闭使用 CLOSING → CLOSED；连接断开为 DISCONNECTED，结果不明确为 UNKNOWN。状态是连接/观测事实，不替代 Task.status。

createSession 先原子检查 Profile/项目/alias/路径披露授权及并发，再写创建意图；事务外请求原生会话，成功保存 external ID、能力和实际配置快照。同 key 返回已有记录，创建中/未知也不自动重复外部创建。丢失 new 响应时没有原生创建幂等键，不按 cwd 猜一个 Session 归属。

DSH 的 close 释放活动 scope、不删除持久化历史。已关闭且原生 ID 已知的对话可 resume；resume 增加 connectionEpoch 并重新检查并发、能力、工作区和模型配置。未解决的旧 prompt 禁止通过 resume 当作新任务重发。活动会话重复 resume 由原生拒绝，不假装恢复成功。

本阶段保守地为每个 Attempt 使用独立 Session。已绑定的 Session 即使恢复历史，也不能悄悄用于另一个 Attempt；会话恢复不等于执行恢复、shell 恢复或事件 replay。

## 失败窗口

创建、恢复、关闭响应超时保留 UNKNOWN；Recovery 将过期生命周期意图标为未知，不直接重放。主机在 ACP 活动事件提交后实际退出的测试保留 Session、dispatch、Evidence 和 Outbox；Operation/费用经过原 Recovery 进入 UNKNOWN，付费预留仍在。

旧连接事件保留原 Session/Attempt 归属；epoch 不匹配的记录为 STALE_CONNECTION，不更新当前结果。进程 kill/dispose 只证明本地连接结束，不构成外部停止或免计费证明。

Profile.runtimeProfile 是部署标识，不能充当已验证的原生 preset；实际模型选择只依据广告配置及响应。原生进程版本与完整安全隔离未安装实测，见 [DSH 边界](DEEPSEEK_HARNESS_ADAPTER.md)。
