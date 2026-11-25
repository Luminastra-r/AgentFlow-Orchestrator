# Usage 标准化

input_tokens / output_tokens / total_tokens / cached_input_tokens / reasoning_tokens 均可为 null。缺失不是零。usage_source 支持 PROVIDER_RESPONSE、PROVIDER_USAGE_API、GATEWAY_ESTIMATE、AGENT_SELF_REPORT、UNAVAILABLE；status 支持 REPORTED、ESTIMATED、PARTIAL、UNKNOWN、UNAVAILABLE。

当前 HTTP Adapter 只从直接响应报告 PROVIDER_RESPONSE。调用前 estimated_input_tokens 仅用于 RESERVE 账本，不能替代结算。完整原生输入/输出/缓存和一致 total 才能结算；其他 Token 计费类别非零但没有可靠映射时标 PARTIAL，保留预留。

| 统一字段 | Responses | Chat / DeepSeek |
| --- | --- | --- |
| input_tokens | input_tokens | prompt_tokens |
| output_tokens | output_tokens | completion_tokens |
| cached_input_tokens | input_tokens_details.cached_tokens | prompt_tokens_details.cached_tokens；DeepSeek 优先 prompt_cache_hit_tokens |
| reasoning_tokens | output_tokens_details.reasoning_tokens | completion_tokens_details.reasoning_tokens |

缓存是输入子集，计费先相减。推理是输出明细，不重复累计。cached>input、reasoning>output、负数、非安全整数、total不匹配均不能结算。缺少推理明细保持 null，不影响已完整报告的输出总量。

raw_usage 保存脱敏后的原生数字字段，other_token_categories 保存其他 details 数字；不持久化任意 Provider 字符串。模型原始响应只保存计量 Evidence 引用而非全文。Agent 自报无法通过既有 BudgetService 可信来源校验。

流式处理 Responses 最终事件、Chat usage-only 或 final-content Usage；同内容重复 Usage 事件只发布一次；冲突事件导致 UNKNOWN。不支持流式 Usage 时仍保留文本，最终费用 UNKNOWN。客户端断开/取消也不能把后续未知费用设零。
