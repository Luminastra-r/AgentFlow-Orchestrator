# External Process Discovery

ManagedProcessDiscovery 仅接受宿主 register 的 PID、Adapter 启动回执及其后代。StdioJsonRpcPeer 提供可选 onSpawn，回执标记 CONFIG_DECLARED，宿主再用 OS Adapter 核实。未登记 PID 在系统查询前被拒绝，不枚举全机进程或读取 environ。

WindowsProcessDiscoveryAdapter 使用有超时和输出上限的定向 CIM 查询，仅 ProcessId=N 或 ParentProcessId=N，数值 PID 校验；不进行无过滤扫描。查询返回 PID/PPID、名称、ExecutablePath、CreationDate；权限不足保持 UNKNOWN。未在本轮对真实 Windows Agent 树做完整验收，测试使用注入的系统查询 Fake。

LinuxProcessDiscoveryAdapter 只读取授权 PID 的 stat/exe/task children，以及 boot_id。身份结合 boot ID 与启动 ticks，避免跨重启 PID 混淆；不读取其他进程环境。Windows/Linux Adapter 都有 Fake 测试，Linux 原生 OS 行为尚未在 Linux 主机实测。

每条观察保留 observation ID、PID/PPID、名称、路径、可执行 Hash、version、start_time、组件/Profile/Agent 归属、tree ID、generation、时间、状态和错误类别。只有显式允许的规范可执行文件才读取 Hash，版本不可确认时为 null。命令行统一 OMITTED，避免参数中的 Token 泄露。最多 256 进程、16 层；观察进程树不等于全部 Socket 受控。
