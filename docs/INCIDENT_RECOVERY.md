# 异常诊断与恢复

## 检测以进展契约为依据

每个 task/stage 定义 `expected_effects`、`first_effect_deadline`、`progress_window`、`absolute_deadline`、计量来源、容忍度和排除条件。有效指标包括：被验证的文件完成、产物内容变化、检查通过、实际供应商调用、有效 checkpoint。进程 CPU、心跳、重复日志、同一句“正在处理”仅为辅助健康信息。

进展契约来自已批准任务类型/计划，不把“必须调用模型”写成所有任务统一规则。纯本地预处理允许模型调用为 0；只有建模步骤明确预期调用时才检查此不一致。初始启动/首次结果/持续进展分开计时，避免慢任务被误判、假活跃无限续命。

## 通用诊断流程

Incident 状态：OPEN→DIAGNOSING→ACTION_PROPOSED→RECOVERING→VERIFYING→RESOLVED；不可自动处理转 WAITING_USER，恢复失败回 DIAGNOSING 但受总次数限制；不再恢复则 CLOSED_UNRESOLVED。

1. 检测器写事实事件和观测覆盖度。按 run/task revision/stage/error class 去重，保存首发及最后出现时间。
2. 程序先冻结风险操作、撤销旧执行资格，采集数据库身份、dispatch receipts、Agent 状态、日志游标、指纹、账本与 checkpoint。
3. 有界唤醒 PM，要求返回证据化假设、缺失观测、建议动作、风险和预计费用。PM 不得用新的“我正在修复”证明根因消失。
4. 对常见可判定故障执行批准策略；语义/架构变化或无法定位的复杂问题才提请 Planner。每个动作仍由程序校验版本、权限、预算、取消确认和重试次数。
5. 恢复先用最小 canary 核对实际副作用，再逐步恢复其余分片。
6. VERIFYING 检查根因条件已消失、预期效果真实出现、旧结果不会污染、新产物达到标准，再结束 Incident。仅“Agent 重新在线”不能 RESOLVED。

## 分类和动作

| 类别 | 必要诊断证据 | 恢复与边界 |
| --- | --- | --- |
| 供应商限流/短时网络错 | 错误码、request ID、是否已发送 | 未发生副作用可退避；发送后不明先核对费用/结果 |
| Agent 断连/控制进程重启 | PID/start time、session/execution id、租约、原生恢复能力 | 可重新接入则核对；不可则隔离旧执行后新 attempt |
| 无有效进展 | 进展契约、真实计量、last checkpoint | 诊断实际启动链，不用延长超时掩盖问题 |
| 协议/指纹/版本不兼容 | producer/consumer schema、payload hash、handshake、active plan | 有已批准迁移则运行；否则 Planner 修订，禁止只改标签 |
| 测试失败/代码冲突 | snapshot、失败命令、Diff、并行资源记录 | 新 attempt 修复；标准不变；冲突由独立集成任务处理 |
| 证据损坏/缺失 | manifest/hash、文件错误、采集器状态 | 可重采集则重采集；不能恢复则未验收 |
| 权限/密钥无效 | 脱敏错误、credential ref、policy | 不扩大权限；WAITING_USER |
| 预算/磁盘耗尽 | settled/reserved/unknown、磁盘状态 | 停止新工作、保全日志；等资源或授权 |
| 观测盲区 | 未覆盖出口、原生日志缺口、游标断裂 | 判定 UNOBSERVABLE；修复计量或暂停，不虚报零调用 |

建议默认配置：接收回执期限 60 秒、建模首次真实调用期限 120 秒、有效进展窗口 10 分钟、诊断 2 次、同类恢复 2 次、Planner 升级 1 次；均是待实测调优的示例，不是上游平台默认值。

## 30 文件 / 160 原始分段 / 759 片段案例

### 已知条件与待证假设

用户给定事实：任务运行两小时，实际模型调用为 0；最终根因是外部 Agent 交接指纹不匹配，旧 v2 交接任务未升级到 v3，建模没有启动。此处是案例推演，不是本次真实执行记录。

输入 manifest 固定为 30 个文件，层级映射为 160 个原始分段和 759 个片段；保存每层稳定 ID、父子关系、输入 hash 及处理器版本。759 不代表必需 759 次调用，可能批处理，预期批次数由批准的 batching policy 定义。

协议版本 `handoff_schema=v2/v3` 与 `plan_version` 分开保存，不能看到“v3”就假定整个计划已升级。假设当前控制面要求 handoff v3，数据库仍有 v2 payload；系统要采集证据证明，而非预写死唯一根因。

### 时间线（示例检测时限）

| 时刻 | 系统行为和证据 | 判定 |
| --- | --- | --- |
| T0 | 本地预处理完成；manifest/切分 hash 可验证，准备交接 | 切分步骤完成不等于建模已启动 |
| T0+60 秒 | 没有有效 worker 接收回执，或回执只有进程 alive | ACK deadline 触发，DISPATCHING→BLOCKED，避免错误显示 RUNNING |
| 若平台曾返回 accepted，T0+120 秒 | 建模 expected provider_sent≥1，但完整网关账本为 0，checkpoint 不变 | task.stalled，Incident OPEN；只发一次诊断 |
| 随后 | PM 查看 active plan/task revision、producer/consumer schema、指纹字段、交接拒绝日志、session/Agent 状态、出口完整性 | 排除限流/模型慢：没有 provider_sent，交接前已失败 |
| 诊断完成 | 日志和 payload 对比表明 v2 与 v3 的字段/规范化规则不同，导致 fingerprint 不一致 | 证据支持兼容性根因，不能靠延长超时或改 hash 绕过 |
| 修复规划 | 冻结交接及建模/汇总下游；Planner 建议显式迁移和 preflight 校验，产出新计划版本 | 标准/协议变化走批准路径；夜间无授权则等待用户 |
| 激活后 | 原子替换计划/任务映射；隔离旧 attempt、取消旧意图、校验新 v3 payload | 新任务用新身份，旧 worker 不可提交有效成果 |
| Canary | 选 1 个未建模且 manifest 固定的文件/批次；有真实 provider request、用量或核对记录、输出 schema 通过 | 证明建模路径真正启动，不以日志文字证明 |
| 扩展执行 | checkpoint 跳过已成功且兼容的切分/建模单元，仅处理未完成部分 | 不重复处理成功文件，内容变化时精确失效 |
| 验证交付 | 30→160→759 的覆盖映射完整，无漏项/重复/错误归属；逐个输出 hash/schema 及汇总检查 | Reviewer 依据真实调用/成果验证，里程碑才可 ACCEPTED |

改进后的系统应在首次效果/回执期限发现问题，无需等待两小时。若导入的是已经挂起两小时的任务，启动 reconcile 检查持久化 deadline 和账本后立即诊断。

### 诊断请求内容

给 PM：预期阶段与效果、最后真实进展、调用账本覆盖度、dispatch/session/attempt 身份、交接 schema 和 fingerprint 算法版本、脱敏拒绝日志、30/160/759 manifest 摘要、可用预算与剩余次数。要求给出“已证实/待排除/缺证据”三类结论和可执行恢复建议。

给 Planner：原始约束、证据化根因、影响闭包、v2/v3 字段差异、可复用项及兼容性证明、受限预算。不是上传全部项目历史。

### 精确复用与最终验证

Checkpoint key = input content hash + processor contract hash + relevant config + output schema + validation revision。`SUCCEEDED` checkpoint 还需输出存在、hash 正确、验收兼容。文件名相同、Agent 说做过、或存在空输出都不能跳过。

本案例模型调用为 0，不能声称已有成功建模文件；可以复用已验证的输入扫描/切分。其他部分成功场景保留成功模型输出：若文件 1–10 已通过且契约兼容，只重做剩余文件；759 片段中的每个单元通过 coverage manifest 精确对账，不以文件总数代替逐项覆盖。

修复验证须包括：旧 v2 payload 确实无法再派发；新 v3 preflight 通过；真实模型调用 >0 且归属当前 attempt；输出满足批处理映射；失败/未知项有清单；无重复收费/重复成功单元；里程碑测试和独立 Reviewer 通过。原异常历史保留到报告。

## 重启与恢复验收矩阵

需在后续故障注入验证：无回执但进程仍活、会话恢复但 shell 消失、取消后旧结果迟到、版本切换中崩溃、磁盘满、预算预留未结算、重复事件、损坏 checkpoint、遥测出口遗漏。未知外部副作用先核对或人工处理；可靠性优先于显示持续 RUNNING。
