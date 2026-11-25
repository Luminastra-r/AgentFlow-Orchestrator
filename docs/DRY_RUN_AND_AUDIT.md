# Dry-run and Audit

沿用当前 flat CLI：npm run runtime-security -- <command> <database> <project-id> [input.json] [--dry-run]。

新命令：config-resolve、config-explain、process-tree、health-check、health-status、unattended-preflight、unattended-require、unattended-launch、permit-inspect、drift-reconcile。保留 scan/scan-save、inventory、assess、findings、gate、drift、report 和 OS preview。config 输入包含 authorized_roots、runtime_profile_id、configuration（profile_dir/home_dir/install_anchor/overlays/允许环境等）。process-tree 输入仅包括显式 roots/executables。

--dry-run 以只读连接打开源库，将现有表复制到独立内存 SQLite，执行相同业务校验/服务。configure、assess、heartbeat、exception、scan-save、drift-reconcile 的事件和记录仅存在内存。源库不能被修改；配置 resolver 只读取。health-check dry-run 只输出探测计划，process-tree dry-run 只输出授权范围；unattended-launch dry-run 不启动 Worker；不会启动 Agent、模型或防火墙操作。失败输入依然失败，不把 dry-run 当作跳过安全检查。

正常 health-check CLI 只装配 Proxy 与未知 Adapter/Session，不冒充完整宿主监控。health-status 按 TTL 返回 EXPIRED；permit-inspect 只读授权及消费状态。所有错误使用固定消息，避免透出配置原文。

审计使用原 append-only runtime_security_records 和 events、Inbox，加 Migration008 的执行上下文、Permit、异步健康 job。保留策略见 CONFIGURATION_DRIFT_MONITORING；尚无自动归档删除器。
