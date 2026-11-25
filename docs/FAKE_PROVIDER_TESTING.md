# Fake Provider 验证

运行 npm run build、npm run typecheck、npm run test。Windows 的 junction 与 loopback HTTP 在受限沙箱中可能 EPERM/EACCES；本阶段在已放行的本地环境执行，没有外部模型网络请求。

tests/integration/model-gateway.test.ts 创建三类本机 HTTP Fake Server，所有调用都经过实际 HttpModelProvider、ModelGateway、OperationService、BudgetService、Evidence 与 SQLite。没有用内存 FakeProvider 替代要验收的 HTTP Adapter。Fake key 不读取真实环境凭据。

覆盖三协议场景的正常非流式/SSE、DeepSeek final-content Usage、其他兼容服务 usage-only chunk、缓存/推理、缺少/不完整用量、超时/断线/非法响应、HTTP 400/401/404/429/503、重复 Usage、取消、最大输出预留、实际超支、调用去重、价格锁定、精度、路由覆盖/白名单/确认、恶意目标字段、代理归属、工具请求转换、防篡改和迁移。

tests/fixtures/model-process-worker.ts 启动独立进程，验证双进程共享预算以及 Provider 调用前/响应后崩溃。既有469项保留，包括全部 Budget Scope、多币种精度守卫、Evidence 来源、过期代际、UNKNOWN核对与账本重复结算测试。

完整日志：.test-data/phase02b/tests.log；基线 .test-data/phase2b-baseline.log。未测试真实账号、真实费率、真实 DSH、多模态、Messages 或完整第三方兼容矩阵。Fake通过仅证明已实现协议与本地治理行为。
