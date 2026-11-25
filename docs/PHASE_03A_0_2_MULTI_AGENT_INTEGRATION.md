# Phase 03A-0.2 Multi-Agent Integration

日期：2026-11-05。协调者拥有公共接口、Composition Root、CLI、共享门禁、Migration 与最终验收。工作区没有 .git；采用文件所有权，不初始化仓库或伪称完成 worktree 合并。

Stage A：configuration、plugin_permissions、host_assembly 和 security_auditor 四角色完成只读调查。容量限制下前三角色并行，审查角色在槽位释放后调查。主 Agent 汇总后冻结 [接口契约](PHASE_03A_0_2_INTERFACE_CONTRACT.md)，再进入实现。

Stage B：A 实现配置/包解析及其 Golden；B 实现 Schema/Capability/Permission；C 实现对象装配验证及生命周期文档。各自范围见接口契约。D 只读审查，没有参与功能开发。主 Agent 实现公共报告、统一 root、live authority、Contract 和门禁衔接。

Stage C：主 Agent 顺序集成共享模块，统一同一 Inventory/Policy/ModelRegistry 的来源，保留原 Registry、预算和事件机制。后续 cli_integration 专门补 CLI 与无副作用验证；fake_e2e 专门补实际 root 的业务链及故障注入，分别拥有独立新文件。原 D 最后复审遇到用量上限，由新的 final_auditor 接替独立只读复审，不把中断报告当作最终通过。

主要接口冲突由协调者解决：配置入口由旧 Cordis 默认兼容层转到增强 Completeness adapter；B 的缺失 effective capabilities 保持 UNKNOWN；C 的对象诊断端口由主 Agent 在原服务增加；监控 scope 区分项目归属和执行模式；原测试装配迁移到真实 root，原名称和断言不降低。

独立审查推动修复：exports 匹配 null 不再落入 default；DENY/REQUIRE_REVIEW 覆盖 ALLOW；禁止公开接口提交自造 VERIFIED 报告；受控配置严格识别原始 JSON；补齐 Evidence/Budget/Attempt/Gateway 的对象身份关系；六项报告与 Contract proof ID 必需；健康消费者不能靠名称冒充；Worker 必须绑定当前 root；Proxy Probe 使用实际监听地址；同名插件配置不歧义放行；原生路径核对实际 Provider 出口；重新解析原生来源检测链接和搜索路径漂移。

没有多个 Agent 同时编辑公共文件，没有子 Agent 自行修改 Migration 或 Composition Root。最终结果、精确测试数和未支持语义见 [阶段报告](PHASE_03A_0_2_REPORT.md)，最终独立复核见 [安全审查](PHASE_03A_0_2_SECURITY_AUDIT.md)。
