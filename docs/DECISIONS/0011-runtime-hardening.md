# ADR 0011 — Source-pinned discovery, durable health and send authorization

Accepted 2026-11-04，限定本轮 Fake/源码范围，阶段仍 PARTIAL。

沿用单包目录，不创建第二套角色、注册、Budget、事件或调度系统。兼容实现固定 Cordis 纯补丁算法，用原样源码函数做 Golden 对照；动态脚本不执行，包解析和 Schema 未确认部分保持 UNKNOWN。

原 Timer/Inbox 事务只入健康 job，并持久化 ready event；I/O 由 EventWorker 组合的 RuntimeMonitorWorker 在事务外执行。Recovery hook 重建持久化 Timer，claim token/lease 防旧结果污染，3次中断后耗尽。健康控制面可在任务 Contract 失效时恢复，不能借此执行任务。

新增008只增加执行上下文、不可变单次 Permit、健康 job；001–007不变。UNATTENDED 标记不依赖旧 OBSERVE；Contract/Generation 在核心写边界验证。预算成功后签发 Permit，HTTP fetch 前复核并一次消费，Provider origin/routing/credential/request 绑定都受检查。消费与网络不是同一事务，OS 强制仍待Phase4。

Dry-run 复用同一业务服务的内存库副本，源库只读；探测只展示计划。历史审计默认保留，自动压缩清理另行设计，禁止静默删除未知费用或安全引用。真实插件 Schema、官方运行解析/动态值、进程权限及跨平台集成仍需后续验证。
