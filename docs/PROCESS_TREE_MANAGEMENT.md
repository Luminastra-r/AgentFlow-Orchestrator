# Process Tree Management

进程身份不是长期 PID：采用 tree ID、启动身份、可执行文件 Hash 和单调 process generation。启动身份变化使 generation 增加并分类 UNKNOWN_PROCESS；旧 root 的 expected_start_time 不会被新 PID 自动继承。inspectAuthorized 也复核身份，不能将复用 PID 标健康。

保留父进程已退出后的已知子进程，发现重新归属和孤儿状态；新后代默认为未知，不自动授权。可传入历史 ProcessObservation 恢复先前跟踪集合，仍需宿主明确注册对应 root。进程不存在返回 EXITED，权限/查询不可靠返回 UNKNOWN。禁止从进程配置声明直接升级 RUNTIME_VERIFIED。

发现层区分 CONFIG_DECLARED、PROCESS_OBSERVED、PROCESS_TREE_OBSERVED；本阶段没有证据将任何真实 DSH 进程升级为 RUNTIME_VERIFIED。父退出不等于子停止；安全暂停也不杀进程、释放 UNKNOWN 预算或重放原请求。Process roots 的自动跨宿主恢复配置仍由受信装配层负责。
