# Model Registry 与角色路由

ModelRegistry 输入不可变配置副本；display_name、model_alias、provider_model_id 分离。只有 provider_model_id 被发送给 API。示例配置默认禁用，不能将显示名称当 API ID。

模型包含 profile/provider、协议、能力、pricing_profile_id、enabled、质量顺序、timeout/retry policy。路由首先查 Project+Role 覆盖，其次 Role 默认值。调用者传入 profile 也必须在该角色批准主模型/显式 fallback 内。

候选依次受 enabled、Task allowed_profiles、所需 capabilities、不可用 Provider 列表和 max_cost 过滤。预算筛选是预筛，实际放行仍使用数据库原子预留，不能依赖内存余额。

FIXED_MODEL 不搜索其他候选；QUALITY_FIRST 按配置 quality_rank 排序；COST_FIRST 按当前价格和预留估计排序；BUDGET_CONSTRAINED 在约束内按显式候选顺序选择。这些都是确定性规则，没有自动评分算法。

Fallback 只使用 allowed + profiles 清单，必要时要求 confirmed_fallback；结果 journal 记录 fallback 和 reduced_confidence。显式请求 fallback 也不能跳过人工确认策略。运行中失败不会触发跨模型重发，尤其 UNKNOWN 不能自动切换模型重复收费。

Task allowlist、Provider 健康状态和确认来自受信宿主 RouteConstraints，当前没有自动健康探测器。代理凭证固定 profile，并在每次调用通过 Attempt 当前计划/代际守卫。示例四角色策略由配置表达，不实现四个 Agent。
