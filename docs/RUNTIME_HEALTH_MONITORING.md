# Runtime Health Monitoring

RuntimeHealthMonitor 使用现有 EventEngine Timer、Delivery、Inbox 和 EventWorker。Timer 投递在同一事务内写 runtime_monitor_jobs，并经 Core 发 RUNTIME_HEALTH_WORK_READY；提交后的原 WakeSignal 唤醒 RuntimeMonitorWorker，在事务外执行异步探测。修复了 Timer 先触发但工作稍后入队导致漏唤醒的窗口。

每个 monitor 只绑定一个 project。Probe 记录 component/type、HEALTHY/DEGRADED/UNAVAILABLE/UNKNOWN/EXPIRED、时间/TTL、latency、Evidence 引用和固定错误类别。Proxy GET /healthz 为只读 loopback 请求，不调用 Provider；Gateway 检查已配置模块；Adapter 仅在实现 probeHealth 时探测；Session 只有可靠 REMOTE_QUERY 才可 HEALTHY，本地记录/握手返回 UNKNOWN；Process 查询授权身份；Budget 读取已有预留，未结算为 DEGRADED；Assessment 检查原门禁。

默认并发 4、单探测 1 秒（允许范围见构造器），最多 64 目标；跨批次也限制未完成 Probe 数量，超时后不支持取消的 Probe 不会无限放大并发。不能终止不合作的用户 Probe，因此生产 Adapter 必须遵守 AbortSignal。

每个 job 的 claim、attempts、fencing token 和 lease 持久化，最多 3 次中断尝试；成功原子提交结果及完成状态。原 Recovery hook 重建下一轮/lease 恢复 Timer，Timer dedupe 和 Inbox 防重复。到达上限后 EXHAUSTED，阻止继续信任健康，需人工检查。健康过期在读取时计算，恢复时追加一次过期事件。健康恢复不自动解除 Assessment 或 Contract 失效。

RuntimeMonitorWorker 复用 EventWorker；HEALTH_ONLY consumer registry 可在任务 Contract 失效时恢复健康控制面，不派发任务。默认 CLI Worker 没有自动装配真实 Adapter/Session monitor；宿主须显式提供 Probe、bindProject、注册 monitor.consumer、schedule，再启动 RuntimeMonitorWorker。
