# Model Provider 官方接口研究

检查日期：2026-11-03（Asia/Shanghai）。仅阅读公开文档和固定源码，没有运行真实模型或 DSH。SUPPORTED 指文档/源码确认，不表示账号授权或真实运行验收。网页无固定 release tag，可能更新；本地研究文本见 `.test-data/phase02b/`。

## OpenAI

| 能力 | 状态 | 依据及实施边界 |
| --- | --- | --- |
| 认证 | SUPPORTED | HTTPS Bearer API Key；实现仅从 Secret Reference 解析 |
| Responses | SUPPORTED | 本项目选择 Responses；Chat Completions 仍是不同协议，不能直接互换请求体 |
| 非流式 | SUPPORTED | POST `/v1/responses`，input、max_output_tokens；返回 output、status、usage |
| 流式 | SUPPORTED | SSE 类型事件；文本增量与最终完成分别处理 |
| 缓存/推理用量 | SUPPORTED | input_tokens_details.cached_tokens 是输入子集；reasoning_tokens 在输出计费中，不能再加一次 |
| JSON 输出 | PARTIAL | 实现 JSON object；完整 JSON Schema Structured Outputs 尚未实现 |
| 本地取消 | SUPPORTED | AbortSignal 关闭连接；不能据此确认远端停止收费 |
| 远端取消/查询 | PARTIAL | Background Responses 有相应生命周期，当前采用 store:false 同步请求，不启用这些能力 |
| 通用 POST 幂等收费保证 | UNKNOWN | 未建立可用于自动重发的官方保证；请求 ID 不等于幂等键 |
| 定价 | SUPPORTED | 官方按模型和计费类别定价；本项目只导入外部整数价格快照，不自动同步 |

依据：[迁移与接口差异](https://developers.openai.com/api/docs/guides/migrate-to-responses)、[流式事件](https://developers.openai.com/api/docs/guides/streaming-responses)、[推理与输出计费](https://developers.openai.com/api/docs/guides/reasoning)、[价格](https://developers.openai.com/api/docs/pricing)、[Background](https://developers.openai.com/api/docs/guides/background)。请求使用 `text.format` 设置 JSON object；不把 Chat 的 `response_format` 原样发送给 Responses。官方推荐迁移至 Responses，不代表所有模型参数或工具都被本项目实现。

## DeepSeek

| 能力 | 状态 | 依据及实施边界 |
| --- | --- | --- |
| Endpoint / 认证 | SUPPORTED | `https://api.deepseek.com`，Bearer；Chat POST `/chat/completions` |
| 兼容范围 | PARTIAL | 实现文本、function tools、JSON object 与 SSE；不推断所有 OpenAI 扩展都支持 |
| API model ID | SUPPORTED | 当前文档列出 deepseek-flash、deepseek-v4-pro；业务显示名称另存，代码不硬编码这些 ID |
| Usage | SUPPORTED | prompt_tokens / completion_tokens / total_tokens；cache hit 是 prompt 子集，miss+hit=prompt |
| 流式 Usage | SUPPORTED | 当前文档最后一个 content chunk 携带 Usage，随后 [DONE]；与独立 usage-only chunk 的兼容服务不同，均可解析 |
| 推理 | SUPPORTED | completion_tokens_details.reasoning_tokens；仅保存明细，不叠加输出收费 |
| 错误 | SUPPORTED | 400/422 参数、401 认证、402 余额、429 限流、500/503 服务故障；消息正文不进入日志 |
| 本地超时 | SUPPORTED | 本地 deadline 可中断；发送后超时不能判断远端是否计费 |
| 远端取消/请求核对/幂等 | UNKNOWN | 未据此开启任何自动重发或费用释放 |
| 价格来源 | SUPPORTED | 官方存在峰谷时段、缓存和输出维度；需管理员生成调用开始时适用的快照，代码不会猜测当前价格 |

依据：[Chat 请求、响应和 Usage](https://api-docs.deepseek.com/api/create-chat-completion/)、[错误码](https://api-docs.deepseek.com/quick_start/error_codes/)、[定价](https://api-docs.deepseek.com/quick_start/pricing/)、[Token](https://api-docs.deepseek.com/quick_start/token_usage/)。价格文件存在不等于实际账单已核验；搜索、文件、图像或其他附加费不在当前纯 Token 计费保证内。

## DSH Provider 层（独立于 ACP）

固定 commit：`ce7073d51254c26cd63b22a60835b8f948deb447`；源码 package 版本 0.2.2-alpha.2。沿用 Phase 2A 的 ACP SDK 1.4.0 研究基线。

| 能力 | 状态 | 源码事实 |
| --- | --- | --- |
| 自定义 Provider / 模型目录 | SUPPORTED | llm-pi-ai providers 字典、api、models；Agent provider/model 选择独立 |
| 自定义 Base URL / Endpoint | SUPPORTED | llm-pi-ai baseURL 进入模型 endpoint；llm-deepseek 也有 baseURL |
| 本地 HTTP 代理配置 | SUPPORTED | 源码提供 endpoint 配置入口；实际安装环境、所有辅助调用覆盖 UNKNOWN |
| OpenAI 兼容调用 | PARTIAL | 可走 pi-ai 对应协议；内置 llm-deepseek 在该提交发送 `/messages`，不能配到 Chat-only 代理后宣称兼容 |
| 流式 Provider 调用 | SUPPORTED | adapter 消费 streamSimple / Messages SSE |
| Provider Usage 保留 | PARTIAL | Provider 层存在 Usage 转换；不能从 ACP context usage 推断账单，更不能证明子 Agent 全部流经代理 |
| 不同角色独立模型/凭证 | PARTIAL | 可配置 provider/model 及 credential reference；本阶段未运行角色 profile 的真实部署 |

固定源码：[pi-ai config](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-pi-ai/src/config.ts)、[pi-ai adapter](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-pi-ai/src/adapter.ts)、[pi-ai stream](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-pi-ai/src/stream.ts)、[DeepSeek config](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-deepseek/src/config.ts)、[DeepSeek adapter](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-deepseek/src/adapter.ts)。未修改 DSH 核心或用户配置。完整可用性和出口强制仍 UNKNOWN。
