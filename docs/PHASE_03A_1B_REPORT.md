# Phase 03A-1B report

PHASE：03A-1B  
STATUS：**PARTIAL**。已实现并验证的单角色 Fake 执行链通过，不满足完整五边跨角色纵向验收；不得视为真实自主交付。

## BASELINE

开发前 build/typecheck 通过；具备本机网络/junction 能力的环境中903/903通过，失败0、跳过0。受限沙箱首轮因loopback与junction限制失败，保留原日志，没有跳过或删断言。最终测试统计及原903项名称/重复次数核对见 `.test-data/phase03a1b/verification.json`。既有903项测试源码未削弱；共享Fake fixture增加显式可选协议，默认行为保留。

## MULTI_AGENT

原生subagents完成调用、交接、证据并行实现与独立只读审查；主Agent集成公共文件、Host、CLI和报告。续接执行中重新分配子Agent完成deferral与崩溃回归。见协作记录。

## DOMAIN_REUSE

复用Role/Handoff Contract、ContextAssembler、Attempt/Operation、Session、ModelJournal、Budget/Evidence/Gate及EventEngine。不可变Invocation claim及Handoff唯一关联使用原command_receipts；无第二套状态机，无010。

## ROLE_INVOCATION

统一RoleInvocationService严格绑定Project/Plan/Task/Attempt/generation、Role版本、Context、授权备注、Backend、预算、deadline和可选Handoff。Gateway路径通过真实HTTP Provider代码调用本机Fake，ACP路径通过实际stdio客户端调用明确协商的Fake Peer。角色升级限额在角色版本/项目范围持久计数。同一Handoff不能通过换UUID重复执行。Role仍必须拥有其Attempt；尚未增加跨角色Operation授权模型。

## CONTEXT_DELIVERY

MODEL使用system角色/批准任务约束和user DATA_ONLY JSON。ACP标准路径拒绝，Fake-only协议分别保留role_instructions/task_constraints/data_only，并由独立peer检查结构及保存实际收到的Package/hash。Session/Attempt先准备再装配Context，Gateway beforeSend和Agent submit前重检当前性。发送凭证保存引用、Hash、Backend、协议版本及时间/结果，不复制完整敏感Prompt。

## HANDOFF

复用原五类VALIDATED契约。实际派发验证覆盖Planner→Builder；EventEngine/Inbox产生ready后在事务外pump调用服务。查询分别显示send/ACK/accept/start/claim/Gate。UNKNOWN/reconcile/cancel沿用原服务，不盲重派。尚未证明五类边全部完成实际派发，不能以契约校验测试冒充。

## SESSION_RECOVERY

原Session创建、绑定、恢复、关闭和能力限制保留。五个新增真实子进程process.exit场景覆盖claim前、claim后外部前、远端收到本地ACK前、Operation终态后、Artifact写入Gate前；重建服务/到期Context后不重复发。claim已落库但尚无Operation时保守保持未决，不支持自动恢复该已知未发送窗口的继续执行。ACK后场景是ACP终态响应后原Operation成功，不是独立早期目标接受ACK。

## EVIDENCE

Worker摘要固定AGENT_SELF_REPORT；系统归属receipt只证明关联。文件路径、真实字节/Hash、输出映射、测试/构建证据仍由原collector/Gate校验。Host集成通过真实Application采集Fake Artifact，再由原Gate ACCEPTED；缺Evidence及旧计划拒绝沿用原门槛和新增collector测试。完整Builder→Reviewer后统一Gate场景未完成，30文件异常本轮没有新增跨角色闭环，仅保留原903覆盖。

## EVENT_FLOW

Invocation/Handoff事实和原operation/agent/evidence/acceptance事件持久化并可消费。同步消费者仅enqueue，网络在事务外。embedding应用须驱动delivery pump；没有自动选择下一业务任务、自动再规划、跨夜调度或完整连续交付协调器。Heartbeat仍只负责健康。

## GOAL_TRACEABILITY

实际批准来源由现有PlanVersion approval/contentHash派生；source_authorization_reference只是备注。Task.requirementIds、Plan snapshot milestones/taskKeys及原Evidence归属继续可追踪。完整Goal/Delivery Contract和分层验收留Phase3B-1。

## COST_AND_BUDGET

MODEL调用使用原Pricing/Budget Reservation/Ledger/Permit与Provider Usage，UNKNOWN保留预留。ACP Fake工作没有实际模型调用，未计为已消费模型预算；ACP usage_update不能当账单。Role费用仍服从原Attempt角色归属；尚无同Attempt跨角色收费扩展。没有真实账单或价格窗口调度。

## SUPERAGENT_AUDIT

固定commit `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`的13份实际文件已下载并检查，包括MIT许可证、0.1.0 manifest及DSH alpha.2依赖、Session/Policy/Outbox/Trigger/Executor/background源码。只读审计，不安装、不复制生产代码。保留现有机制，采用事务外副作用及边界分离设计；详细对照见SUPERAGENT_REUSE_AUDIT。

## HOST_INTEGRATION

composeRuntimeHost为唯一root，装配调用、交接、证据服务及可选真实Adapter/peer/Session Manager。Verifier核对同一对象/数据库/消费者/恢复/探针关系。MODEL_ONLY、AGENT_EXECUTION_FAKE_VERIFIED及AGENT_EXECUTION_REAL_NOT_VERIFIED明确区分；受控真实Agent装配仍BLOCKED。Fake健康观测不能证明OS/远端进程隔离。

## TESTS

最终 **938/938通过，失败0、跳过0、取消0**；新增35项，原903项名称及重复次数全部保留。build/typecheck通过；verification.json、final.tap及日志同目录。中间回归的失败保留并在修复后重新完整执行，不计为最终通过证据。

## MIGRATIONS

新增Migration：无。001–009文件Hash逐项对照开发前快照。原迁移升级/checksum/FK/并发/进程测试继续运行。新增Invocation崩溃测试使用实际SQLite文件、FK及integrity_check。没有自动迁移用户data数据库。

## SECURITY

不降低RolePermission、Host Security、Gateway transport fence、Permit或UNKNOWN预算标准。独立审查发现并推动修复Handoff重复UUID、取消竞态、外项目关联、升级次数、拒绝审计、deferral查询与Context发送窗口。接口仍是受信同进程应用控制面，不是恶意同进程代码沙箱。

## ARCHITECTURE_CHANGES

ADR0014记录基于引用的Invocation、Fake协议及保留原角色归属边界的必要性。新增CLI为只读已有库/项目范围查询，不创建Worker或发请求。

## UNRESOLVED

1. **阻塞本阶段PASS：** 完整同Task跨角色链和全部五类实际Handoff派发未实现；须设计最小目标Attempt/Role Operation授权关联并同时审核预算/Permit归属。
2. **恢复能力不足：** claim持久化到Operation创建间崩溃保守挂起；不重复但不能自动继续。真正独立目标ACK/远端查询受标准ACP限制。
3. 未新增完整A–J场景矩阵：取消/旧计划/30文件部分依赖原覆盖，没有本轮完整跨角色组合；不可将全套单元/集成通过等同完整验收。
4. 下一任务自动执行、Milestone/Project验收、Night Dev、真实DSH/LLM、OS隔离及L1/L2/L3均未实现或未验证，仍需后续阶段。

## NEXT_PHASE

先补齐本阶段跨角色关联、可靠续跑和综合故障矩阵再争取03A-1B PASS；其后Phase3B-1才进入Goal-Driven Delivery & Layered Acceptance，不以PARTIAL自动推进下一阶段。

## 必须明确回答

| # | 问题 | 回答 |
| --- | --- | --- |
| 1 | 实际派发Role Invocation？ | 是，限定Fake单角色及已测试边。 |
| 2 | 复用原Role/Handoff Contract？ | 是。 |
| 3 | Application层调用Fake ACP？ | 是，显式测试扩展。 |
| 4 | 原Gateway调用Fake Provider？ | 是。 |
| 5 | 发送前重新验证Context？ | 是，含最终发送边界。 |
| 6 | 可靠ACK与UNKNOWN？ | 部分：原Operation事实/UNKNOWN可靠保留，ACP无独立早期接受ACK。 |
| 7 | 防非幂等重复派发？ | 是，稳定claim/Handoff binding和原Operation fence。 |
| 8 | 崩溃恢复？ | 部分：不盲重发，claim前后窗口不全部自动续跑。 |
| 9 | 旧Plan结果隔离？ | 是，原Gate/归属保留；完整本轮跨角色组合仍缺。 |
| 10 | 区分自报与真实Evidence？ | 是。 |
| 11 | 通过原Execution Gate？ | 是，已测试Fake单角色Host链；完整跨角色链否。 |
| 12 | 结果事件持久化且可消费？ | 是。 |
| 13 | 下一任务自动接续？ | 否。 |
| 14 | 项目级验收？ | 否。 |
| 15 | 真实DSH连接？ | 否。 |
| 16 | 真实LLM调用？ | 否。 |
| 17 | Night Dev？ | 否。 |
| 18 | 遵守Host/预算/授权边界？ | 是；未为了PASS放松角色归属。 |


Final review boundary: the current negotiated Fake Agent execution path permits Builder only, rechecks SUBMIT_TASK_RESULT and MODIFY_SOURCE_CODE against the actual workspace, and refuses other Agent roles until their remote execution policy can be verified. Role text is not an OS tool sandbox. Host proof also checks the negotiated Context protocol; unresolved Session identity is UNKNOWN health.
