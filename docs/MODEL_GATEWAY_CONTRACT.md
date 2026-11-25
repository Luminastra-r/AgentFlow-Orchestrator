# Model Gateway 与预算契约

## 两条调用路径必须统一治理

1. Core 发起 PM/Planner/Reviewer：通过网关公共调用端口。
2. 外部 Builder Agent 内部调用模型：优先配置获授权的网关协议出口，并覆盖子 Agent、摘要、重试等辅助调用；或由已验证的原生预算/计量接口提供等效控制。不能只统计 AgentFlow 自己直接发的请求。

网关提供供应商驱动与必要的协议入口；“所有供应商都兼容 OpenAI”不是前提。驱动声明协议、流支持、取消、用量/缓存、幂等/查询、结构化输出等能力。外部 Agent 不支持所需出口时保持能力缺口，不能假装硬预算已生效。

模型与 Agent 路由分开：role→model alias→provider/model profile；task→adapter/capability。Planner/Reviewer 可用同一 API profile，但上下文/权限不同。Builder 最终实际模型须与批准配置核对；不能因平台内部默认值悄悄变化。

## 调用接口（语言中立设计）

| 操作 | 输入 | 输出/保证 |
| --- | --- | --- |
| resolveRoute | role、task_kind、所需能力、data_class、policy、budget | 有效 profile/version、价格快照、路由理由；无合适候选则拒绝 |
| reserveBudget | project/run/milestone/task scopes、调用估计、currency | reservation_id、上界、有效期；嵌套账户一个事务检查 |
| invoke / stream | call_id、dispatch_key、reservation、route、context bundle、output cap、deadline、trace | provider_request_id、结构化片段、finish reason、usage、cost confidence |
| cancel / reconcile | call_id、provider_request_id | 停止确认/用量核对/UNKNOWN；取消不代表免计费 |
| recordExternalUsage | external call id、source、role/attempt、原生用量证据 | 去重后的账本项，不能额外再记一次网关已记录费用 |
| settleReservation | reservation、真实用量/价格、confidence | actual charge、剩余预留、未知负债与超限事件 |

调用记录状态：PREPARED、SENT、STREAMING、SUCCEEDED、FAILED、CANCELLED、UNKNOWN。HTTP/流中断不证明模型没被调用；生成结束不证明代码正确。对无法查询且不支持幂等的供应商，不自动重发语义相同调用。

## 调用账本

每行保存：call_id、parent_call_id、provider_request_id、origin（core/agent/child/compaction/check）、project/run/plan/task revision/attempt/role、adapter/session、provider/model/profile revision、context_bundle hash、开始结束、status/error、input/output tokens、cache_read/cache_write tokens（可空）、reasoning tokens（可空）、原生 usage、price_version、currency、estimated/reserved/settled cost、confidence、重试关联。

未知字段是 null/UNKNOWN，不是 0。计量来源可为网关直接响应、供应商账单、受信原生日志或估算，并展示完整性。只统计根调用总额或叶子明细，不能把供应商包含子项的汇总和子调用重复相加。

## 定价和预算

价格配置按供应商、opaque model id、计费维度、币种、有效时间和来源版本化；不嵌入当前型号价格。价格变化只作用后续预留，历史费用保留当时快照，结算差异做 adjustment。

成本计算先将供应商字段归一成**互斥计费桶**：普通输入、缓存读取、缓存写入、输出、其他收费项，再按该价格版本求和。不同供应商缓存字段可能是输入子集或额外计费；没有映射依据不能简单做 input + cache。缓存命中率只在供应商提供可解释计数时显示，否则 UNKNOWN。多币种账户分别限制；汇总换汇须显式配置汇率和时间。

每个账户可用额度 = limit − settled − active reservations − unreserved unknown liability。某次未结算调用已有 reservation 时，其 UNKNOWN 费用由原预留承接，不能再加一遍。项目、Run、里程碑、任务，以及角色/模型调用次数限额同时检查；未归属里程碑的规划调用落在 Run 的专门规划额度。

并发预留原子更新全部作用域，不能先各自查余额再同时花费。预留包含最大输入、输出上限、供应商附加费和可控重试上界；供应商未知定价/输入上限无法建立安全上界则拒绝硬预算调用。预留在调用关闭且结算可信后释放；断线或重启不自动回收已发送的未知费用。

示例（纯算术，非实际价格）：项目限额 100 单位，结算 60、在途预留 30、无预留未知负债 5，可用 5；新的 8 单位调用应拒绝。任务还有余额也不能突破项目限额。

## 停止与升级策略

- 接近上限先停止非必需探索，保留已批准的验收/诊断额度；预警阈值属于配置。
- 预留失败写 `budget.exceeded`，停止该作用域新调用/派发，取消可控在途工作；已花费用继续记账。
- 硬预算约束可控的新请求，不保证取消已经抵达供应商的收费。需要绝对账户级封顶时，要求供应商配额/独立密钥限额并验证；不能承诺本地取消即可绝对零超支。
- 默认同一 Incident：普通瞬时故障程序重试最多 2 次；PM 诊断最多 2 次；满足明确触发条件后高能力 Planner 最多 1 次。次数是建议配置，不能绕过总预算与截止时间。
- 升级需根因证据、低成本方案已失败或明确能力不适配、预估成本、获准 route、权限不扩张；普通语法错误不自动升级。
- Reviewer 不得为省预算临时换成未经批准的低等级验收；余额不足则暂停验收，报告未完成。

## 真实调用与零调用判定

分别记录 requested、gateway_received、provider_sent、provider_acknowledged、usage_reported，不把网关连接成功当作真实推理。供应商请求 ID/返回/账单或可核对本地模型执行记录是更强证据。

进展契约声明某步骤预期 `provider_sent >= 1` 及 first_effect_deadline。如果网关覆盖完整且到期仍 0，可判定模型阶段没有启动；遥测不完整时只能判“不可观测”，不能武断断言调用为 0。外部 Agent 绕过网关的能力在夜间放行前必须消除或有等效核对。

## Phase 3B-4 price window snapshots

分时价格不引入第二套计费路径。可信 Price Window Policy 会把当前窗口段的已批准费率派生为普通 `PricingSnapshot`，其 `pricingProfileId` 继承自已验证的源快照；`PRICING_PROFILE_MISMATCH` 检查保持不变。Gateway 仍只按当前有效的 PricingSnapshot 准备预算与 Operation，Ledger/Usage/Budget 归属不变。
