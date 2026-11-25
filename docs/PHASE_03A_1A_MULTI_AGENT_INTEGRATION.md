# Phase 03A-1A Multi-Agent Integration

日期：2026-11-06。主Agent与A/B/C三个开发角色、D独立只读审查角色协作。项目没有Git仓库，未初始化Git或伪称使用Worktree；按文件所有权隔离。

Stage A：A调查角色/Profile/路由和权限；B调查原Context/Evidence/版本记录；C调查装配/预算/Handoff；D调查信任和旁路风险。容量4包含主Agent，因此D在A/B/C调查释放槽位后执行，开发期也在槽位释放后接续复审。主Agent冻结PHASE_03A_1A_INTERFACE_CONTRACT和公共domain/role-context.ts后才启动模块功能开发。

Stage B：A扩展既有AgentRegistry，实现roles/role-service.ts及21项Role测试和3份文档；B实现context/sources.ts及14项来源测试和3份文档；C实现assembler/handoff及23项测试、共享fixture和3份文档。主Agent维护公共Schema、009、entitySchemas、Host、导出和集成测试。未并发修改同一公共文件。

Stage C：主Agent将实际Budget实例传入Role服务，统一Package workspace、升级原因和来源版本规则，串通原Security Gate及实际root；新增Host/30文件场景和5项Migration/独立进程事务测试。D只读审查，发现EXECUTE_TESTS省略tool的授权缺口，由A修复并新增拒绝回归，D最终复核支持范围无未关闭P1。

集成修正包括：不使用占位Evidence/第二Budget对象；角色升级缩权使旧权限失效；空Attempt不能绕过head；同源同版本冲突拒绝、不同版本保留审计；完整Package和REUSED内容均计预算；Handoff不削弱批准Task标准；Reviewer→PM必须有真实REVIEW_REPORT引用；数据正文不提升为系统指令。所有旧测试名称与断言保留，唯一旧测试安排调整是Migration008用例明确迁移到008，继续保留原数量8和checksum断言。

最终测试证据及边界见[阶段报告](PHASE_03A_1A_REPORT.md)，独立复核见[审查报告](PHASE_03A_1A_SECURITY_REVIEW.md)。没有自动Agent调度、真实模型调用、DSH安装连接或防火墙修改。
