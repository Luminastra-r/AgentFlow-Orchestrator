# Phase03A-1B.1 — Reliable Cross-Role Execution Closure

PHASE：03A-1B.1  
STATUS：**PASS — Fake Cross-Role Execution Scope**。限定本机Fake协议及受信应用控制面，不是Real DSH、Autonomous Project Delivery或Night Dev PASS。

## BASELINE

开发前build/typecheck通过，938/938测试通过，失败/跳过0。保存 baseline.tap、测试源文件Hash及001–009迁移Hash于`.test-data/phase03a1b1`。新增功能使用显式ATOMIC_V1协议，保留旧调用/旧崩溃语义，不改写原测试断言。

## DOMAIN_REUSE

选择方案B：保留同一Task的Builder Attempt，独立Role Invocation绑定独立原ExternalOperation。新增可选不可变executionRoleId/roleContractId/invocationId字段，原command_receipts保存调用和Handoff关联、派发意图。使用原RoleRegistry/Context/Session/EventEngine/Budget/Evidence/Gate。无需新的Invocation生命周期表或Migration010；原JSON身份保护触发器已经保护新增字段。设计及选择依据见DOMAIN_GAP_ANALYSIS和ADR0015。

## MULTI_AGENT

A负责Invocation/授权，B负责Backend准备发送拆分、交接/恢复，C负责成果集及完整五边修复验收，主Agent负责公共schema、预算/Permit、Gate、Host、集成及回归。D只读审查，A另对其他Owner文件交叉审查并明确不是自我独立验收。原生subagent及所有权详情见MULTI_AGENT_REPORT。

## CROSS_ROLE_AUTHORIZATION

Attempt.assignedRole始终Builder。PM/Planner/Reviewer以独立Invocation/Operation在同Task/Plan/Attempt/generation作用域内调用批准模型；每个Operation派生实际Role，禁止caller传Role字符串冒用Builder。一次Invocation最多授权一个Operation，Model request_id必须等于invocation_id，Profile/route与当前Role批准集合相交。Builder ACP仍需其实际写权限及Owner；Reviewer/PM没有源码修改或批准计划权限。

## HANDOFF_FIVE_EDGE

完整应用链：初始PM模型调用→PM→Planner→Builder→Reviewer（REQUEST_CHANGES）→PM→Builder（一次受控修复）→Reviewer（PASS）→PM→原Task Gate。七次交接覆盖五种边，8个Operation含6次本机Fake模型请求和2次Fake ACP Builder执行。每次角色Context重新装配、原Handoff重新验证，source/target invocation关联、Task/Plan/Attempt/generation、Operation及Context引用可审计。没有直接写数据库成功状态。

## DISPATCH_RECOVERY

ATOMIC_V1在单SQLite事务提交Invocation Claim、Handoff关联、原PREPARED Operation、预算预留及引用型Dispatch Intent。事务回滚不留下半个执行身份。PREPARED/count0/null发送时间允许重建同请求和恢复原Operation；准备事务内崩溃回滚，提交后未发可自动继续。Permit签发与DISPATCHING在同事务，PREPARED没有旧Permit可复用。

旧03A-1B inspection-only claim保留原语义，不被静默转换为发送授权。新的可恢复路径明确选择ATOMIC_V1。证据已落库但尚未Gate时保留事实，由显式、幂等的验收处理进入原Gate；未取得当前Review/Test条件的工作不会因重启自动完成。

## ACK_UNKNOWN

请求发送、传输ACK、可观测目标接收、执行/结果声称和正式验收分别查询。Fake HTTP或ACP响应丢失、进程进入DISPATCHING后中断均不推断未发送，原Recovery转UNKNOWN或要求人工核对。标准ACP没有独立远端任务查询/幂等prompt，未虚构该能力。取消请求不是外部停止确认，UNKNOWN费用不释放。

## SESSION_RECOVERY

Builder初次执行及修复使用独立实际Session，仍锚定原Builder Attempt。修复只在先前执行已终态且Session关闭后准备，不改Owner。跨进程恢复仅对证明未发送、无prompt事件、保持原外部Session身份且声明支持resume的PREPARED操作重新绑定；失败/不支持保留UNKNOWN。不恢复或重放可能已发送的prompt。真实DSH子进程/OS隔离未验证。

## CONTEXT_ISOLATION

目标Role使用自己的当前Package，引用批准要求/计划、成果/测试/异常及验收条件。不同角色不共享Builder Prompt、工具或Session。Role版本、Plan、Attempt/head/generation、来源Hash/TTL、workspace和安全状态在发送前复查；低层Invocation发送也必须携带受信当前性守卫。新Reviewer响应必须明确绑定ResultSet ID和snapshot hash，不能用包含多个成果集的Context把旧PASS重新绑定到新成果。

## EVIDENCE_ACCEPTANCE

真实Fake Worker写Artifact，原授权collector读取文件并核Hash，独立Node检查器实际执行Task测试并记录退出码/快照。不可变ResultSet只引用当前Artifact/Manifest/Test；历史成果、旧失败Review和费用保留。Reviewer结构化报告从实际Provider响应解析并绑定唯一审查目标。REQUEST_CHANGES在ExecutionGate.submit内部阻止完成；PASS仅满足Review条件，仍须全部确定性成果、测试、静止、费用与计划条件通过。正式Acceptance的reviewerVerdict来自已核对的当前报告，不由Agent直接写Task状态。

## COST_ATTRIBUTION

原Budget ROLE账户及Ledger的roleId使用实际Operation角色，ModelJournal和Permit一致。Project/Plan/Task/Attempt限制仍同时适用。四次PM1/Planner1/Reviewer2调用的精确费用计数另有测试，重复调用不重复结算；Builder Fake ACP无实际模型Usage，不伪记已消费模型费用。UNKNOWN预留和其它Role费用不混用。Handoff最终复核只抵回它自己的匹配、仍HELD预留，不豁免未知费用或超支。

## EVENT_FLOW

原EventEngine/Inbox把Handoff请求转为ready，事务外HandoffWorker复用原EventWorker和提交后WakeSignal派发、恢复。原Operation/Agent/Evidence/Review/Gate事件持久化可消费。完成的是已授权Handoff链；未实现Task Accepted后自动选择下一业务Task、动态规划或项目级自主交付。

## HOST_SECURITY

完整链使用composeRuntimeHost唯一装配入口，实际对象/数据库/Adapter/ACP/Context/Gateway/Permit/预算/证据/消费者/恢复关系受HostAssemblyVerifier检查。标记仅AGENT_EXECUTION_FAKE_VERIFIED，受控真实Agent执行仍BLOCKED。标准ACP不支持本阶段结构化角色协议时拒绝。无真实DSH、真实LLM、用户DSH配置、防火墙或OS隔离变更。

## MIGRATIONS

无新增010。001–009逐项Hash保护；旧数据库JSON记录继续可读，新字段可选，缺省归属仍为原Attempt Owner。原迁移升级/checksum/FK测试保留。新增并发关联、不可变Operation身份及真实进程崩溃测试使用原SQLite事务和历史记录，不引入另一个账本或状态机。

## TESTS

**997/997通过，失败0、跳过0、取消0；新增59项。build/typecheck通过。原938项测试名及重复次数保留，原单元/集成测试源码Hash全部未变，001–009迁移Hash全部未变。** 机器记录见`.test-data/phase03a1b1/verification.json`及final.tap。中间失败日志保留，不当作最终通过证据。核心证据包括完整五边一次修复、35项逐边故障、独立进程ATOMIC恢复、30文件本轮PM→Planner升级、跨角色旧计划隔离、成本归属/延期及Review重绑防伪。

## UNRESOLVED

标准ACP的独立远端执行查询/幂等发送/账单/静止保证仍不支持，不能安全核对的工作保持UNKNOWN或人工处理。Legacy inspection-only调用不会自动升级ATOMIC协议。恶意同进程代码、数据库管理员和任意远端工具隔离不是本地受信控制面的安全边界。未实现真实DSH/LLM、跨业务Task自主推进、Integration/Milestone/Project验收、Night Dev或价格窗口调度器。

## NEXT_PHASE

限定Fake跨角色退出条件通过后，Phase3B-1建立Goal-Driven Delivery与分层验收。3B-2再做跨Task持续推进/有界修复，3B-4再做成本窗口/Night Dev，Phase4验证真实环境L1/L2/L3。本报告不提前授予这些能力。

## 必须逐项回答

| # | 问题 | 最终回答 |
| --- | --- | --- |
| 1 | 五类Handoff真实Application派发？ | 是，完整链与35项逐边测试通过。 |
| 2 | 完整跨角色纵向链？ | 是，一次受控修复及原Gate通过。 |
| 3 | 未改Builder Attempt Owner？ | 是。 |
| 4 | 跨Role Operation授权？ | 是，Invocation派生不可变实际角色。 |
| 5 | 角色费用准确归属？ | 是，原Budget/Ledger/Journal/Permit一致。 |
| 6 | Context和权限隔离？ | 是，目标包重建及发送复核。 |
| 7 | 可证明未发送窗口自动续跑？ | 是，ATOMIC_V1原PREPARED Operation；legacy保持原语义。 |
| 8 | 不可核对远端UNKNOWN保留？ | 是。 |
| 9 | 避免重复外部执行？ | 稳定身份、单Operation和dispatch fence。 |
| 10 | Review与正式Acceptance分开？ | 是，Gate内独立校验。 |
| 11 | 完整五边综合测试？ | 是，最终综合测试通过。 |
| 12 | 本轮30文件异常跨角色？ | 是，Incident→真实PM/Planner调用，不批准新计划。 |
| 13 | 保留原938？ | 是，Hash与TAP名称/次数比对通过。 |
| 14 | 无真实DSH或LLM？ | 是。 |
| 15 | 无完整项目Task自动接续？ | 是。 |
| 16 | 无Night Dev？ | 是。 |
| 17 | 未降低安全/预算/Evidence要求？ | 是，另见独立审查及最终回归。 |


Validation execution note: two unrestricted-concurrency runs had different legacy short-timeout HTTP failures; logs are retained. Test file concurrency is now bounded to four in npm test. All997 assertions ran successfully with original timeout values and all938 original test sources unchanged. Inner concurrency, independent-process crash and fault tests remain active. Independent D source review closed the integration findings; no real external service was used.
