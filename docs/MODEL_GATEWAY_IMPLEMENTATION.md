# Model Gateway 实现

2026-11-03。沿用单包 TypeScript 模块化单体，没有人为拆成新 monorepo。领域在 `src/domain/model-gateway.ts`，Provider / Journal 端口在 `src/ports/`，路由和协调在 `src/application/`，HTTP / Proxy / SQLite 在 Infrastructure。

ModelProvider 提供 getCapabilities、invoke、stream、normalizeUsage、normalizeError。Core 不导入具体 HTTP Provider。ModelGateway 拥有一组 Provider 桥接器，经原 OperationService 执行 MODEL_INVOCATION。原 Attempt / Evidence / Budget / Recovery 没有复制。

ModelRequest 包含 request/project/plan/task/attempt/role、可选 profile、messages、response_format、max_output_tokens、estimated_input_tokens、timeout、可选 temperature/key。provider_id、requested_model 来自批准路由；operation_id 在事务内创建，组成 ProviderRequest，客户端不能伪造归属。工具定义、调用及结果使用中立字段；Responses 的工具暂时明确拒绝。

ModelResponse 包含 provider request ID、模型、文本、结束原因、时间、Usage 和 Evidence ID。raw_response_evidence 指向脱敏的计量事实，默认不保存原始 prompt/响应正文；raw_usage 仅保留数字计量字段。流式文本由调用者逐段消费，最终 response_content 为空，避免为了 Usage 重建全部正文。

stream 是异步生成器，事件为 text / usage / complete / error；Infrastructure 另有 wire 原始字节事件供代理。单槽握手机制向上游施加背压。1 MiB SSE frame 限制，4 MiB 非流式响应限制，不无限缓存整条流。

装配顺序：openDatabase → migrate → SqliteExecutionStore / ExecutionKernel → EvidenceService / BudgetService → ModelRegistry → HttpModelProvider → SqliteModelJournal → ModelGateway。调用必须绑定当前可执行 Attempt，且批准契约允许 MODEL_INVOCATION。CLI 默认不注册和启动真实 Provider。

成功或 UNKNOWN 的持久化调用都拒绝同 request_id 再发；查看 journal / Operation 后显式核对。崩溃恢复仍调用原 operations.recover；恢复不执行网络请求。旧请求正文只保存 hash，重启不能偷偷恢复付费提交。
