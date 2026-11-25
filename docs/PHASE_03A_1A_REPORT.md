# Phase 03A-1A — Agent Role System & Context Architecture

日期：2026-11-06（Asia/Shanghai）。PHASE：03A-1A。

STATUS：**PASS（限定角色与Context契约工程范围）**。本报告范围仅为角色职责/权限、可信Context和Handoff契约，不代表真实Agent自主协作、真实模型或Night Dev已验收。

## BASELINE

开发前build/typecheck通过，838/838原测试通过。原测试名称、次数和断言保留；唯一旧源文件安排修改是runtime-authorization.test.ts的Migration008用例明确调用migrations.slice(0,8)，继续原样断言升级到8并保留旧checksum。未修改其他旧测试或通过skip掩盖失败。

## MULTI_AGENT

主Agent与A角色/权限、B Context来源、C装配/Handoff、D只读审查共5个角色，按Stage A调查→公共契约→Stage B独立模块→Stage C统一集成执行。无Git使用文件所有权；并发上限4使D在槽位释放后复审。详见[协作报告](PHASE_03A_1A_MULTI_AGENT_INTEGRATION.md)。

## ROLE_CONTRACT

建立PM、Planner、Builder、Reviewer四类严格Role Contract，包含职责、允许/禁止动作、Capability、工具、Backend、模型/Context/预算/升级/Review策略及不可变版本Hash。既有AgentRegistry增加Role版本方法，不新增平行Registry。角色类型固定权限上限，配置只能缩小；更新追加新版本并检查父版本/连续序号，旧版本不继续授权。

Role与厂商无关，MODEL_GATEWAY不需要伪造Adapter，AGENT_ADAPTER绑定现有AgentProfile和实际SUPPORT Capability。可独立更换各Role批准模型/Backend，不将GPT/DeepSeek写入领域判断。

## ROLE_PERMISSION

RolePermissionService按持久化Project+Role+Task+执行scope判断，核对实际批准活动Plan、Attempt/head/generation/epoch、工作区、规范路径和显式工具，再通过原Security Gate。执行动作不能以null Attempt或终态Attempt取得权限。PM无APPROVE_PLAN，Planner/Reviewer不能修改源码，Builder不能批准里程碑或提高预算。Review只输出建议，不能将自然语言转为Task COMPLETED。

D发现EXECUTE_TESTS省略tool可跳过工具名单，已修复为必须明确批准工具，新增省略/未知/角色升级移除工具后的拒绝回归。受信本地Role注册、批准来源发布和Evidence Recorder不是Agent工具接口；本阶段没有对恶意同进程代码提供隔离沙箱。

## MODEL_ROUTING

复用原ModelRegistry和批准RoleRoute，COST_FIRST/QUALITY_FIRST只在授权Profile/Fallback集合内解析。QUALITY_FIRST及更高质量fallback需要明确批准升级原因；六种原因保持契约，普通Task事件不会触发模型。Agent Backend实际Profile默认模型必须匹配批准路由；UNKNOWN/PARTIAL必需Capability拒绝。

读取同一个BudgetService的实际余额/占用/未知阻止状态及Role费用上限，不另建账本；输出authorization_only/invocation_started:false，不预留、不发请求。请求估算不是费用证明，真正调用仍须原预算预留、Gate和Permit。升级max_requests是未来执行策略配置，本阶段不执行或消耗调用额度。

## CONTEXT_ARCHITECTURE

四层Project/Plan/Execution/Evidence已建模。原计划、任务、执行和Evidence保留事实源引用；新来源表只保存元数据/Hash，原始批准文档等没有既有记录时可保存脱敏正文。没有复制项目数据库或另建Evidence系统。版本更新追加，旧记录和Package保留审计。

## CONTEXT_PROVENANCE

来源带project/plan/task/attempt/generation、source_reference/version、Hash、验证、信任、敏感级别和时间。批准资料使用受信publishApproved，普通register不能自报批准。Agent Summary、自报、系统事实、真实Evidence区分；Evidence实时检查原字节、所有权、撤销和有效期，Hash正确不提升来源信任。

同一来源身份/版本不同正文拒绝SOURCE_CONFLICT；新版本替代当前选择，旧版本historical仅审计。所有正文固定DATA_ONLY，instruction_reference只指向角色版本Hash，README/代码/日志不成为system指令。脱敏采用现有规则，SECRET资料拒绝装配；不宣称完成语义DLP或能证明未来LLM绝对不受文本注入影响。

## CONTEXT_ASSEMBLY

ContextAssembler按角色装配不可变RoleContextPackage，明确included/omitted和原因、Role/Plan/Task/Attempt/generation/workspace、指令引用、来源Hash和有效期。固定最低资料不能由Role配置或请求取消：原始需求、批准计划、当前Task与安全约束；PM增加执行事实，Reviewer增加可信原始Evidence。PM不默认获取源码，Planner/Builder/Reviewer代码读取仍受路径权限。

必要资料缺失、无效或超预算返回CONTEXT_INCOMPLETE，validateCurrent拒绝继续。Reviewer只有Builder总结时无法满足可信Evidence条件。Package只构造输入快照，不发模型请求、不启动Session。

## TOKEN_BUDGET

原Gateway没有可靠Tokenizer，显式采用UTF8_BYTES_UPPER_BOUND估算完整序列化Package、角色指令和结构开销，不等同Usage。上限取Role与Invocation预算较小值，必需优先，可选去重/省略均记录；必要条件不静默截断。

previous_package_id仅限同Project/Role版本/Task/Plan/Attempt/generation/workspace，记录新增/复用/过期/排除，REUSED仍计完整本轮预算。来源元数据筛选后只解析相关正文；这是引用/Hash和Package复用，不宣称已实现Provider prompt cache、零I/O读取、Embedding或RAG。

## PLAN_VERSION_ISOLATION

当前装配重新验证活动批准Plan和execution head。旧v2 Package审计保留，v3激活后不能用于当前执行；旧Attempt的结果、Evidence和成本保留原归属，不能重新标成v3。Role缩权更新和源Hash/版本变化也使旧Package失效。原PlanVersion DRAFT/APPROVED与活动指针机制未被替换。

## HANDOFF_CONTRACT

PM→Planner、Planner→Builder、Builder→Reviewer、Reviewer→PM、PM→Builder五类契约严格校验源/目标角色、目标Package、版本/代际、原Artifact、deadline、预算scope和权限。PM升级需明确原因和原Incident，常规修复需Incident；Reviewer交回需REVIEW_REPORT。交接不能削弱原Task的预期输出和requiredChecks。

通过后仅追加VALIDATED契约，稳定ID/幂等key相同内容重放返回原记录、冲突拒绝。没有实际派发、确认、重试或UNKNOWN执行状态机，不把Planner建议视为批准。持久化契约不构成下一阶段的执行权限。

## HOST_INTEGRATION

composeRuntimeHost实际注入AgentRegistry、RolePermissionService、ContextSourceService、ContextAssembler和HandoffService；Verifier检查同一数据库/Kernel/Evidence/ModelRegistry/Security/Budget及服务引用。MODEL_ONLY继续通过原Fake链，角色预检不绕过Security Gate，也不创建Operation或费用。

ContextAssembler作为独立组件装配；它没有冒充未来AGENT_EXECUTION的完整Context发送/Session生命周期组件。AGENT_EXECUTION缺Adapter/ACP/Context Management等仍BLOCKED，TEST_ONLY角色场景不产生正式无人值守部署授权。

## 30_FILE_CASE

测试以实际Core创建/批准/激活v2，任务契约30文件/160分段/759片段，Fake交接v2与worker v3指纹不兼容、实际模型成功调用0。受信检查器保存确切协议版本和指纹Evidence，Incident保留零调用、自报和观测引用；运输层通用错误脱敏不被错误解释为原始错误详情。确认未发送后通过原Operation服务取消，不盲重发。

PM Package包含原Operation事实并区分Agent自报；Planner Package取得原始需求、计划、Incident和指纹证据，PM可生成VALIDATED升级契约。Planner不能批准覆盖v2。旧执行先通过原隔离Evidence，v3由原审批/激活服务生效，旧Context/Builder权限拒绝，旧Evidence不能注册为v3；Reviewer重新装配v3真实测试Evidence。全程没有模型推理或真实DSH，检查器/业务资料明确TEST_ONLY。

## TESTS

**903/903 PASS，失败0、跳过0、取消0；build和typecheck通过。** 原838项TAP名称与重复次数全部保留，新增65项：Role21、Context来源14、Assembly/Handoff23、Host/30文件2、Migration/独立进程5。001–008文件Hash全部未变。

证据目录.test-data/phase03a1a：baseline.tap、final.tap、verification.json、final-build.log、final-typecheck.log、final-complete-tests.log。开发中完整回归902/903的失败是新增30文件测试安排错误，保留final-tests.log/intermediate.tap；修正原Operation确认未发送后的取消安排和四角色明确出口策略后，定向及最终完整回归通过。生产Security Gate未降低，未将失败记为通过。未新增依赖，本阶段未重新进行在线依赖审计。

## MIGRATIONS

新增009 role-context-contracts，四表role_contract_versions、context_source_references、context_package_records、handoff_contracts，FK、唯一版本/幂等约束和append-only trigger。复用原ExecutionKernel/receipt事务。测试包括008→009、旧Project行/checksum、DDL失败回滚/重跑、漂移拒绝、FK、独立进程提交/事务中退出恢复、双进程同请求幂等。001–008禁止修改，以最终Hash证据核对；未自动迁移用户data数据库。

## ARCHITECTURE_CHANGES

新增[ADR0013](DECISIONS/0013-agent-role-context-contracts.md)。公共严格Schema统一，现有AgentRegistry/ExecutionStore扩展，不引入额外调度器、Budget、Model Gateway、Adapter、Plan状态机或Web后台。新增12份要求文档和独立审查，更新README/索引/路线。

## UNRESOLVED

下一阶段仍需Role Invocation、Context发送、Handoff确认/执行/恢复及实际Gateway/Agent Adapter衔接；高能力调用次数的实际消耗/幂等应在执行事务中实现。本阶段的本地管理API不具备远程认证或恶意进程隔离，来源敏感级别由可信策略提供，自动分类/语义DLP不在范围。大规模来源索引分页及Provider缓存可后续优化。真实DSH、LLM、OS隔离和Night Dev未验收，继承3A-0.2部署边界。

## 必须回答

| 问题 | 回答 |
| --- | --- |
| 1. 建立四角色？ | 是，固定职责上限及版本化配置。 |
| 2. 独立切换Role模型？ | 是，经原ModelRegistry/Route及Backend一致性检查。 |
| 3. 复用原Registry？ | 是，AgentRegistry管理版本，不另建注册中心。 |
| 4. 防角色越权？ | 是，在受信控制面通过真实scope、路径、工具及Security Gate约束。 |
| 5. 按角色装配必要Context？ | 是，固定最低资料及来源验证。 |
| 6. 避免每次整个历史？ | 是，元数据筛选、相关正文及增量Hash复用；不承诺零I/O。 |
| 7. 区分事实/摘要/Evidence？ | 是，原来源和信任分级，DATA_ONLY。 |
| 8. Token预算？ | 是，明确字节上界估算，不冒充Usage。 |
| 9. 拒绝缺必要信息？ | 是，CONTEXT_INCOMPLETE不能通过当前校验。 |
| 10. 旧计划Context隔离？ | 是，Plan/head/generation/Hash和Role版本复核。 |
| 11. 五类Handoff？ | 是，数据/权限/版本/Evidence与幂等持久化契约。 |
| 12. 仍无真实自动Agent调度？ | 是。 |
| 13. 仍无真实LLM？ | 是。 |
| 14. 仍无真实DSH连接？ | 是。 |
| 15. AGENT_EXECUTION遵守Host Gate？ | 是，缺真实组件仍BLOCKED，没有占位提权。 |

## NEXT_PHASE

Phase3A-1B接入Role Invocation和可靠交接：发送前复核当前Package、原Gate/Permit/预算、调用幂等、ACK/UNKNOWN核对、取消恢复及真实Adapter能力。之后Phase3B才进行事件驱动AI协调、动态规划、异常诊断、里程碑LLM验收和夜间策略；本阶段未提前实施。
