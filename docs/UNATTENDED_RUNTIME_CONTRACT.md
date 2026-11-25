# Unattended Runtime Contract

历史未标记项目沿用 INTERACTIVE/OBSERVE 兼容；无人值守入口使用独立的 runtime_execution_contexts，execution_mode=UNATTENDED。require(project) 先持久化缺失 Contract 的拒绝状态；approve 只能保存通过 preflight 的受信 Contract。不能通过重新 configure 为 OBSERVE 使已标记项目降级放行。

Contract 绑定 project/profile、UNATTENDED、STRICT/ENFORCE、inventory/assessment ID、policy version、model routing version、credential mapping version、批准与过期时间。当前策略 Hash、generation、健康、Assessment、CRITICAL、UNKNOWN paid Operation 都复核。默认 STRICT；ENFORCE 必须附带责任人、原因、同项目范围和覆盖 Contract 期限的授权，普通豁免不能解除 CRITICAL。

SQLite 业务写边界覆盖 Run ACTIVE、Plan 激活、Task READY、Attempt、Session 创建/恢复、Agent Dispatch、付费准备/派发。EventWorker STARTING 也检查已标记项目；仅专用于健康与暂停的 registry 可恢复健康控制面。UnattendedLauncher 复用 Core 激活已有批准 Plan/Run，再启动原 EventWorker，不实现角色 Agent 或夜间工作流。

CLI unattended-launch/preflight 不允许缺失 Contract 降为 OBSERVE。宿主必须明确声明并持久化执行意图；系统不能从一个未标记的历史交互式调用推断用户其实想无人值守。Contract 的 model routing digest 在 ModelGateway 真实发送链路复核；启动时没有独立遍历整个 ModelRegistry 的装配证明，真实运行环境因此仍不能验收为 PASS。

Contract 管理是受信本地 API，不是身份认证服务。不同项目任务共用 generic Worker 时，任何失效的已标记项目会保守阻止普通 Worker 启动；不是按未知 Worker 字符串猜测项目归属。
