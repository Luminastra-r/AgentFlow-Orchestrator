# Pricing 与费用计算

Pricing Registry 直接复用 BudgetService.createPricing / pricing 和 pricing_snapshots，不建立平行定价账本。字段扩展 pricingProfileId、effectiveTo、pricingSource、verification，旧 JSON 兼容。缺少来源默认 USER_CONFIG_UNVERIFIED / UNVERIFIED。

| 需求字段 | 现有快照字段 |
| --- | --- |
| pricing_snapshot_id / provider_id / model_id | id / provider / modelId |
| currency / created_at | currency / createdAt |
| 每百万输入/输出/缓存价格 | inputPrice / outputPrice / cachedInputPrice，tokensPerPriceUnit=1000000 |
| 最小计价精度 | unitsPerCurrency，例如 Nano-USD 使用 1000000000 |
| 生效区间 / 来源 | effectiveAt / effectiveTo / pricingSource / verification |

金额必须是安全整数；BigInt 乘法、求和、除法及向上取整，再校验安全整数范围。沿用 ceil(((input-cached)*inputPrice+cached*cachedInputPrice+output*outputPrice)/tokensPerPriceUnit)。reasoning 已在输出内，不另加费用。单独计价 reasoning、cache-write、audio 等尚未定义互斥计费映射，因此对应 Usage 保留 PARTIAL，不假装精确计费。

调用开始时绑定当前快照，pricingProfileId（缺省 pricingVersion）必须匹配模型 profile。新调用不能用过期/未来/陈旧快照；历史结算始终使用 Operation 绑定快照。不同币种与 unitsPerCurrency 由原预算账户守卫隔离，无隐式换汇。

最大输出必纳入预留；缓存价格高于普通输入时按更高输入桶预留。estimated_input_tokens 是调用者提供的保守输入上界，没有伪称已实现 tokenizer；实际超额仍如实入账并阻断后续调用。

测试使用虚构价格，费用不是实际 Provider 账单。官方价格的峰谷、服务档位和附加费应由管理员在配置快照中显式选择；该模块不抓取或猜测市场价，也不提供已结算金额覆盖更新或在线退款入口。
