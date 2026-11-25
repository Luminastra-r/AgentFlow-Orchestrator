# Configuration Drift Monitoring

RuntimeDriftMonitor 将 Cordis resolver、受控文件观察和 ManagedProcessDiscovery 接回原 RuntimeSecurity。文件 watch 只提供 dirty 提示；每次 DRIFT Probe 都重新进行 Hash/生效配置对账，重启后仍完整重扫。通过现有 Timer HealthMonitor 调度 probe()，执行前继续保留原文件/策略门禁复核。

新指纹追加 configuration/inventory；识别插件新增/删除/版本变化、配置/Provider 变化，以及进程新增/退出/未知。策略和凭证映射的 configure/invalidate 继续提高以 invalidation 历史计数表示的 security generation，旧 Assessment、Contract、Permit 随之失效。插件入口 JS 字节也纳入指纹。

当前 Provider 变化分类较保守，任一生效配置变化可能归为 PROVIDER_CHANGED；完整的配置类型级最小差异、任意动态包/进程环境、Socket 遥测和完整 INFO/MEDIUM/HIGH/CRITICAL 自动处置矩阵尚未完成。不能把保守暂停解释成外部副作用已停止。人工重新评估之后仍需显式状态机恢复，并核对旧 UNKNOWN Operation。

历史健康/配置/进程/Permit 默认全部保留，不自动删除；运行中引用、UNKNOWN 成本、未消费授权及审批关联记录永久保留至人工解除。建议每 30 天导出校验 Hash 的冷归档，至少保存一年；删除必须通过另行审阅的离线维护迁移，同时保留所有引用闭包。本阶段没有绕过 append-only 触发器的自动清理命令；大规模运行的归档/压缩实现仍待后续完成。
