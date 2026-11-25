# Phase 02B 验收报告

PHASE：02B

STATUS：**PARTIAL**。独立 Gateway、三类 Provider 协议、路由、Usage、价格和既有预算集成已经实现并通过 Fake 验证。DSH 原生 Messages、完整参数/多模态兼容和所有内部调用出口覆盖尚未完成，不能据此放行完整 DSH 无人值守计量。

日期：2026-11-03（Asia/Shanghai）。工作区没有 Git 仓库，未初始化 Git、提交、推送或部署。

## BASELINE

开发前 npm run build、npm run typecheck、npm run test 通过，469/469。沙箱首次因 Windows junction EPERM 失败，放行后原测试完整通过；没有删除或跳过该安全测试。

最终535项，535通过，0失败、0跳过、0取消。原469个测试名称全部保留，新增66项。最终 build/typecheck通过，CLI provider配置查询与model_calls查询smoke通过。证据：`.test-data/phase2b-baseline.log`、`.test-data/phase02b/{build.log,typecheck.log,tests.log,verification.json}`。Fake Server 的 loopback 网络也在放行环境执行，不连接真实供应商。

## OFFICIAL_RESEARCH

见 [官方研究](MODEL_PROVIDER_RESEARCH.md)。OpenAI官方文档当前推荐Responses，本项目使用store:false；DeepSeek当前Chat文档确认final-content Usage、缓存/推理字段及API ID与显示名称区别。只记录官方价格来源，不硬编码现行市场价。

DSH固定commit ce7073d51254c26cd63b22a60835b8f948deb447，源码0.2.2-alpha.2，沿用ACP SDK1.4.0。分别读取Provider config/adapter/stream与Phase2A ACP源码：自定义baseURL确实存在；内置DeepSeek已经是Messages传输，pi-ai可声明其他协议。能力逐项区分SUPPORTED/PARTIAL/UNSUPPORTED/UNKNOWN。网页是2026-11-03读取的在线文档，未假装固定发行版。

## MODEL_GATEWAY / PROVIDERS

独立ModelProvider Contract、Request/Response、标准事件及Infrastructure wire事件；Core只依赖端口。OpenAI Responses、DeepSeek Chat、OpenAI-compatible Chat/Responses均可装配。生产便捷类与Fake测试共用HttpModelProvider实现。

支持非流式、SSE、文本、Chat function tools、JSON object、超时和本地取消；标准流式结果不缓存全部文本。Responses工具、完整JSON Schema、多模态和Messages尚不支持。Provider错误保留固定分类，不保存原错误正文。

OperationService仍是持久化副作用状态源；当前HTTP桥接在请求期间保守保持DISPATCHING，最终返回后提交结果，不单独持久化每个Provider ACK/generating中间状态。这是可观测性缺口；超时/崩溃恢复仍正确保留UNKNOWN费用。

## MODEL_REGISTRY

Role默认、Project覆盖、Task候选限制、预算预筛、capabilities、Provider可用状态与显式Fallback。QUALITY_FIRST/COST_FIRST/FIXED_MODEL/BUDGET_CONSTRAINED是基础确定性规则。Fallback确认和降低可信等级落入journal。失败不自动换模型；健康状态与Task限制由受信宿主传入，未实现自动探测器。

## USAGE

Provider直接响应优先，缺失用量为null/UNKNOWN，不写零；部分或矛盾Usage不能结算。Cached作为input子集，reasoning作为output明细，其他非零未知价格类别保留PARTIAL。流式支持最终Usage、同值去重和冲突拒绝。Agent自报无法通过原预算可信来源验证。

raw_usage为经过字段约束和脱敏的数字原生字段，raw_response_evidence为计量Evidence引用，不保存未脱敏全文。调用前估算只进入RESERVE；没有可靠tokenizer，要求调用方或网关凭证提供保守输入上界。

## PRICING

复用原pricing_snapshots/BigInt计算；新增兼容可选的来源、验证状态、profile和到期字段，默认UNVERIFIED。价格在调用开始时锁定，历史结算使用原快照。币种与单位由原账户守卫隔离；无浮点累计。实际超预留如实记账、触发阻断。

测试费率完全虚构，不等于真实账单。单独reasoning/cache-write/audio、服务档位附加费、自动峰谷价格同步和退款/冲正命令尚未实现；未知类别不能伪装为精确结算。

## BUDGET

直接复用Phase1C Account/Reservation/Ledger/Attempt/Operation/Evidence。准备、原子预留及model_calls归属同事务；网络在提交后。预留包括最大输出，缓存更贵时使用较高输入费率。完整可信Usage进入原settle，自动释放差额，重复结算保护保留。

原有全部Budget Scope和双进程测试保留；新增两个独立Gateway进程共享同一个SQLite项目账户（1000单位、每次900预留），只有一笔到达HTTP Provider并结算。真实SQLite并发证明，不是内存锁模拟。

## UNKNOWN

已发送超时、断线、取消、非法响应和缺少最终Usage均保留预留，actualCost=null。同request_id拒绝重发，无Provider幂等保证时不自动重试。明确未发送的本地失败使用原核对/取消证明释放；其余无查询能力进入MANUAL_REVIEW。

新增子进程在发送前exit42和响应后exit43，过期恢复UNKNOWN，预算保留且重试被拒。现有旧Attempt/fence、崩溃后结算和安全重试测试继续通过。当前没有Provider Usage API自动补账或远端取消实现。

## DSH_METERING / SECURITY

已实现Loopback独立Chat代理，使用独立Credential的SHA-256绑定Project/Role/Attempt/Profile，校验有效期、撤销、模型白名单、输出上限；每次仍复核当前Attempt身份。支持文本、function tools、tool results和reasoning context。SSE原字节逐块转发，单槽背压，无整流缓存。

认证、请求大小/并发/超时限制、固定上游、拒绝目标URL参数和redirect、错误脱敏已实现。API Key通过Secret Reference注入；配置、SQLite、Evidence和日志不保存key。仅以独立Fake key测试，不读取真实账号密钥。控制面配置及文件ACL仍属受信部署边界，不宣称本地代理等于OS网络沙箱。

DSH可配置自定义baseURL，但不能直接把Messages指向Chat代理。pi-ai Chat路径是源码确认的可行接法，尚未与真实DSH或完整Fake DSH模型客户端验证；子Agent/compaction/SDK重试全覆盖及出口强制仍未知。

## MIGRATIONS / ARCHITECTURE_CHANGES

新增且仅新增005 model-gateway：model_calls审计表及归属不可变/禁止删除触发器；未创建平行账本。001–004 SQL未修改，旧JSON定价兼容。测试v4数据库保留Project原行和全部旧迁移checksum，升级后integrity_check=ok、foreign_key_check为空。

用户data目录内现有数据库未自动修改；只在测试隔离库和CLI smoke库执行迁移。下次受信宿主migrate会增量升级。当前没有新增npm依赖。架构变更见 [ADR0008](DECISIONS/0008-model-gateway-metering.md)。

## UNRESOLVED / NEXT_PHASE

阶段未完成项：DSH原生Messages/多模态/供应商扩展、完整DSH Provider配置协议测试、所有辅助请求的计量覆盖、Provider远端查询/取消和费用冲正命令，以及独立持久化ACK/generating状态。当前有限自动重试为0次，最大dispatch1，不把未知请求当作瞬时失败重发。

Phase3A建议先补齐上述DSH计量与取消/隔离验收，再讨论四角色Agent。真实DSH安装、真实账号小额调用与OS出口验证须另行授权；本次没有实施这些动作。

## 十项明确回答

| 问题 | 回答 |
| --- | --- |
| 1. 可独立调用不同Provider？ | 是，代码及Fake HTTP协议验证；真实账号运行未验证 |
| 2. 按Role路由？ | 是，含Project覆盖/Task约束/显式Fallback |
| 3. 可获取真实Provider Usage？ | Adapter从原生HTTP响应提取；本次响应仅来自Fake Server，未声称真实Provider账单验证 |
| 4. 区分真实与估算？ | 是，来源/状态分离，估算只预留 |
| 5. 历史费用准确？ | 已支持类别按锁定快照精确计算；依赖配置价格正确，不等于真实费用已核验 |
| 6. 复用1C Budget Ledger？ | 是，无新账本 |
| 7. UNKNOWN不重复扣费/盲重试？ | 是，保留预留、请求去重、安全核对，进程崩溃实测 |
| 8. DSH可经过Proxy？ | 源码支持配置出口，Chat代理已Fake验证；真实DSH/完整协议覆盖尚未通过 |
| 9. 具体限制？ | 默认Messages协议、未支持参数/多模态、子Agent与辅助调用覆盖及OS出口强制 |
| 10. 完全未调用真实模型/连接DSH？ | 是；未安装DSH、未修改用户现有DSH配置、未读取真实API密钥 |

Fake测试通过、官方文档确认、账号能力与真实环境验证是四种不同事实。本报告的PARTIAL不会把其中任何一种替代另一种。
