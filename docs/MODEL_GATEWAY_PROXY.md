# Metering Proxy

代码：src/infrastructure/adapters/model-metering-proxy.ts。库式显式启动，默认只 listen 127.0.0.1，端口可为0；CLI 不会自动开启服务。

POST /v1/chat/completions，Bearer Gateway Credential。凭证哈希精确匹配并校验有效期/撤销；不可用凭证401，模型白名单403，并发满429，超大请求413，未声明参数400。只有受信 Provider 配置能指定目标 URL；请求体 target_url 等字段拒绝，redirect:error 防止跳转转发。

默认1 MiB请求、8并发、60秒超时；宿主应把超时配置为 Model Profile 允许范围。凭证还限制最大输出和输入预留上界。每次调用继续经过既有 Attempt/epoch/generation、项目预算和 Task 契约守卫。hash 比较使用 timingSafeEqual；凭证明文只在请求认证时短暂存在，不持久化。

流式转发 Provider 原始 wire 字节，遇到下游背压等待 drain；没有为了 Usage 缓存整条响应。标准化解析与最终结算在相同消费链中进行；下游断开 AbortSignal 传播至 Provider，本地断开不保证远端停止。Provider [DONE] 可以在本地结算完成前到达客户端，审计完成应以 Operation/Ledger 为准。

非流式输出保留文本、reasoning_content、function tool_calls 与标准 Usage，不返回供应商任意扩展。stream_options/include_usage 支持声明用途；上游可增加最终 Usage 以完成计量。Messages、音视频、n>1、任意 vendor extensions 不支持；图片按 [2C 参数矩阵](DSH_PARAMETER_COMPATIBILITY.md) 显式启用，会明确拒绝。没有开放管理 HTTP API、跨主机监听、任意 URL 代理、日志正文或 key 输出。

API Key 由 Provider Secret resolver 在转发前注入，DSH 只持有网关凭证。源码/测试证明的是声明协议子集，不等于真实 DSH 安装兼容或 OS 级出口强制。
