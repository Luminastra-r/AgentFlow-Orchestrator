# Budget Governance

金额采用非负安全整数最小计价单位，`unitsPerCurrency` 明确精度；例如 USD、1,000,000 表示每美元一百万单位。累加/乘法使用 BigInt，再检查安全整数范围。不用浮点金额累计；不同币种不自动换汇。

## 定价配置

`BudgetService.createPricing(config,key)` 从外部配置创建不可变快照。字段：provider/model、currency、unitsPerCurrency、inputPrice/outputPrice/cachedInputPrice、tokensPerPriceUnit、effectiveAt、pricingVersion。核心没有真实模型价格或市场抓取。

计算：ceil(((inputTokens-cachedTokens)×inputPrice + cachedTokens×cachedInputPrice + outputTokens×outputPrice) / tokensPerPriceUnit)。cachedTokens 不得大于 inputTokens。按单次调用向上取整，避免低估小额调用。

`pricing(provider,model)` 查询当前生效快照；新 Operation 拒绝旧/未来价格。已准备 Operation 永久绑定原快照，之后价格变化不重算旧账。相同生效时间按配置追加顺序选择最后快照。

## 账户与预留

支持 PROJECT / PLAN_VERSION / TASK / ATTEMPT / ROLE / MODEL。MODEL 的 scopeId 为 `provider/modelId`。匹配作用域和全部祖先共同约束；角色/模型是正交限制，不必强制放进单一父链。付费调用必须匹配项目根账户。

账户配置包含 hardLimit、reservationLimit（总未结算预留上限）、warningThresholdBps、unknownCostPolicy。账户和价格当前不可修改；本阶段配置为创建时配置，不提供在线重置/提高额度入口。

预留在 BEGIN IMMEDIATE 内检查全部账户：已支出 + 全部未结算预留 + 本次预留不超过 hardLimit；未结算预留总额不超过 reservationLimit；未知费用策略允许继续。任一账户拒绝则不产生部分预留/账本扣款，写拒绝事件。两个独立进程的并发测试证明项目 200 单位不能同时预留两笔 180 单位。

账本 RESERVE、UNKNOWN、SETTLE 只追加，每笔预留每种记录最多一条。记录 project/task/attempt/operation、模型、tokens、estimatedCost、actualCost、currency、pricingSnapshot、usageStatus、sourceEvidence。余额由所有 Reservation 推导，不依赖可漂移的内存余额。

## 结算与未知

可信 Provider/运行时/人工 MODEL_USAGE_RECORD 与对应 Operation、provider、model、usage 匹配后结算。按固定快照计算 actualCost，释放差额；同笔结算重复不扣款，改变原 usage/费用被拒绝。

结果或费用未知：actualCost=null，不记零；保留完整预留，追加 UNKNOWN。BLOCK_NEW 为默认保守策略。HOLD_AND_CONTINUE 仅允许在剩余额度和所有限制内继续，不释放未知占用。运行中的部分 Usage 不当作最终账单。

成功结果提交后、结算前崩溃也会被 recovery 识别为未知费用。Provider 支持时 `reconcileCost` 查询最终 Usage；不支持时保留未结算状态，由可信人工依据处理，不虚构 Provider 账单。

只有持久化证明请求未发送的 PREPARED Operation 才能本地取消并按零费用释放；同一取消 key 可重放。不能用这个入口释放 UNKNOWN 费用。

实际费用高于预留时仍记录真实支出，触发 OVERRUN 并阻止相关账户后续付费调用，即使尚未达到项目 hardLimit。hardLimit 超支单独展示 overrun，available 下限为零，历史事实不被改写。跨越 warningThreshold 时写事件；达到 hardLimit 或 unknown-cost 策略门槛阻止新付费 Operation。

预留是估算控制，无法保证供应商最终费用永远不超过估算。真正硬限制需要未来 Provider 的输出/调用上限与可靠计量共同约束，本阶段没有真实 token 计量或真实费用统计。

查询：`budgets`、`budget-balance`、`budget-ledger`、`unsettled-costs`，见 [Fake 测试与 CLI](FAKE_ADAPTER_TESTING.md)。
