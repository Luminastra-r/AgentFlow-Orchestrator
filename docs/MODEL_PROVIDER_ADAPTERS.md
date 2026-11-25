# Model Provider Adapters

OpenAIProvider 默认 `https://api.openai.com/v1`、Responses；DeepSeekProvider 默认 `https://api.deepseek.com`、Chat Completions。HttpModelProvider 是三种 kind 共用的 HTTP 协议实现，可配置 compatible 的 endpoint、protocol、secret_ref、capabilities。Fake 测试通过同一个 HttpModelProvider 实现，生产便捷类只固定 endpoint，不另藏一套逻辑。

认证由注入的 resolver 获取，例如 ref.startsWith('env:') 后读取指定环境变量。配置只能存引用，不写入 SQLite、Evidence 或日志。测试只提供固定 Fake key，未读取真实 key。请求 redirect:error，拒绝 URL 内凭据、query、fragment；非 HTTPS 只允许显式授权的 loopback 测试目标。用户请求不能选择 upstream URL。

OpenAI 使用 input/max_output_tokens/store:false/text.format；Chat 使用 messages/max_tokens/response_format/stream_options。Chat function tools 使用中立定义转换；不支持的 Responses tools 在发送前拒绝。非流式 tool_calls 返回到标准 response；流式 tool/reasoning 原始字节由 proxy 保留，标准文本事件仅包含可见文本。

Usage 缺失或矛盾不会生成零用量。超时、断线、JSON/SSE 错误使用固定错误码，Provider 原始错误正文/堆栈不持久化。401、429、404、503 等可区分；任何已发送错误没有可靠计费证明时保留未知费用。没有自动重试；配置当前 max_attempts=1。

没有启用 Provider POST 幂等、remote cancel、Usage API lookup。桥接 query 仅支持当前进程持有的明确未发送证明；其余进入 MANUAL_REVIEW。AbortSignal 只终止本地请求，不宣称远端计算已停。

兼容能力必须按 endpoint 声明并测试。JSON object 已实现，完整 JSON Schema、Responses tools、图像/音频、多候选、Messages 协议暂未支持。
