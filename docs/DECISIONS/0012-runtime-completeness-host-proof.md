# ADR 0012 — Runtime completeness and live Host proof

日期：2026-11-05。状态：Accepted，限定应用控制面。

UNATTENDED 的持久化 Contract 必须绑定本次宿主实例、实际对象装配指纹和同一 Inventory 的六项完整性报告。数据库中的历史 VERIFIED JSON 只作为审计记录；授权时必须存在当前连接对应的 live Host，重新检查对象关系、配置来源、策略、路由和凭证版本。重启不继承原进程的授权。

使用一个 composeRuntimeHost 组装原 Core、EventEngine、Gateway、Permit、Budget、Evidence、安全与监控服务。HostAssemblyVerifier 检查对象身份和依赖关系，不另建 Plugin/Provider Registry。配置解析、包解析和插件验证使用独立模块，但通过原 Inventory/Finding/Assessment 和 runtime_security_records 汇合；复用 Migration 001–008，不增加009。

六项必需条件各自为 VERIFIED 才能授权，UNKNOWN/PARTIAL/BLOCKED 不被其他成功项抵消。插件验证只证明静态声明一致性。重复激活同名插件在逐实例配置身份尚未支持前阻止通过；省略 effective capabilities 不能视为空权限。配置中不执行任意 JavaScript。原生解析来源在授权时重新解析并比较指纹，以识别链接目标切换和包搜索优先级变化。

MODEL_ONLY 对当前模型执行链做完整装配检查，明确缺少的 Agent/ACP/Context 组件，不允许 Agent/Session 执行边界。AGENT_EXECUTION 只有实际附加组件全部可验证才可通过，不使用空对象补齐。健康和暂停消费者使用工厂产生的进程内身份，不能仅凭名字成为恢复控制面。

Fake Host 通过实际 root、loopback HTTP Provider 和原业务服务验证；不以数据库直接写入组件成功标志代替。CLI 跨进程读取旧 proof 不能获得 live 权限；dry-run 不启动 Worker、不联网、不产生模型费用，也不承诺启动成功。

代价是每次授权增加有界静态解析及对象检查，且 live authority 绑定当前 SQLite 连接。未来部署需要受信宿主和真实动态配置快照。该方案不证明任意插件行为、远端 DSH/Session 健康或 OS 网络隔离；Permit 消费与 Socket 发送仍不是一个原子事务。
