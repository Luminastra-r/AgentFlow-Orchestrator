# Phase 02C 验收报告

PHASE：02C

STATUS：**PARTIAL**。已补齐声明范围内的Chat SDK兼容、中间状态、计量和费用修正；完整DSH插件/外部子进程覆盖与真实配置出口证明仍未完成。不得把SDK模拟调用视为真实Harness运行。

## BASELINE / TESTS

开发前build/typecheck和535/535通过。原535个测试名称全部保留，不删除、不跳过；新增40项，最终575/575通过，失败/跳过/取消均为0。build/typecheck通过，此前在线npm audit为0告警（本轮未重新联网审计）。本轮最终结果及原535名称保留核对见 `.test-data/phase02c/revalidation-verification.json`（先前568项结果保留在verification.json）；最终机器可读完整日志 `.test-data/latest-tests.tap`。本轮日志为 `.test-data/phase02c/revalidation-build.log`、`revalidation-typecheck.log`、`revalidation-final-tests.log`。Windows沙箱限制导致的junction/loopback失败与自动审批超时未计为通过；后来在获准环境实际重跑。

## DSH_SOURCE_AUDIT

固定commit ce7073d51254c26cd63b22a60835b8f948deb447，源码0.2.2-alpha.2，ACP SDK1.4.0。审计Provider schema/catalog/context/adapter/stream、Messages serializer/translator、主Agent loop、compaction summarizer、title helper、retry policy、in-process和external subagent代码。

主循环ReactLoopAgent.prepareRequest→LlmService.prepareCall；step消费preparedCall.stream或llm.stream，工具后进入下一step；request-error waterfall可以显式retry。Compaction可覆盖独立summarizationProvider/model；标题辅助请求有独立route，不能只检查主Agent。外部ACP/SDK/Codex/Claude/OAR子进程不能证明自动继承出口，任意插件和实验性全部提示标题插件也未形成完整运行证明。详见 [源码矩阵](DSH_MODEL_CALL_PATH_AUDIT.md)。

## PROTOCOL_COMPATIBILITY / PARAMETER_COMPATIBILITY

选择路线A，DSH原生PiAiProviderProfile支持api=openai-completions、baseURL、models、apiKeyEnv、headers和compat。实际测试开发依赖pi-ai1.3.0加官方patch，SHA256与DSH锁文件一致；并非仅用手写HTTP模拟SDK。

文本/system/developer、函数工具及结果、SSE、reasoning_content回放、两种输出cap字段、temperature/top_p/stop、JSON object和受限图片输入已实现。图片按Provider/Profile显式opt-in，保留MIME和image_url/data内容；大小/个数/签名检查，不转成普通文本。JSON Schema、named forced tool、reasoning控制、多模态audio/video等显式拒绝。Messages未实现，路线A可用时不做有损转换。见 [参数矩阵](DSH_PARAMETER_COMPATIBILITY.md)。

## METERING_COVERAGE / FAKE_DSH

真实patched SDK→实际Proxy→原ModelGateway→HTTP Adapter→Fake Provider→Evidence→原Budget Ledger。Project A17次实际SDK POST：PM2、Planner3、Builder主5、子4、Compaction2、显式retry request1；17个Operation、17份最终Usage、17笔结算，无重复收费。虚构费率每次270单位，共4590，held0，角色/Task/Attempt归属一致。另有后台/title/subagent/resume/summary、并发角色、工具循环及图片SDK场景。

这里的主/子/摘要调度是FakeRuntime场景；没有执行完整DSH的Agent/compaction/retry插件。DSH源码将SDK maxRetries固定为0；故障测试验证无隐藏SDK重发，17次场景中的retry是显式的新请求标签，不是对完整DSH恢复插件或SDK自动重试策略的运行验收。每个实际进入代理的POST都会创建独立Operation。

完整应用层覆盖保持PARTIAL。外部子进程和未知插件不能标PASS；源码审计不等于运行覆盖。详细分层见 [覆盖报告](DSH_METERING_COVERAGE.md)。

## OPERATION_LIFECYCLE

原OperationService新增受dispatch token/lease保护的observe，HTTP有效响应头记录ACKNOWLEDGED，首个解析生成数据记录RUNNING/firstTokenAt，原生Usage到达记录usageReceivedAt，正常最终状态仍由原dispatch/settle提交。Append-only model_observations保存节点和Provider ID，不逐Token落库。旧Attempt与过期token不能变成当前有效结果。

原发送前/响应后崩溃用例保留；新增ACK、RUNNING、USAGE节点真实子进程exit44，恢复UNKNOWN并保持完整预留、不盲重发。非流式firstTokenAt仅表示完成正文可解析时间，不声称测到远端首Token。

## RECONCILIATION / CANCELLATION

Provider可选queryOperationStatus/queryUsage/cancelOperation端口已建立；真实同步OpenAI/DeepSeek适配器未宣称具备请求级核对或远端停止。Fake请求级能力测试验证补账和重复核对。ModelReconciliation写可信Evidence并调用原settle；冲突写model_usage_conflicts，不覆盖旧账。人工CLI可确认最终Usage。

local abort、CANCEL_REQUESTED、远端确认/仍在运行/未知分别审计；没有明确能力保持UNKNOWN。即使远端确认取消也不把未知费用设零。未查询真实Provider账户汇总，不用汇总账单推断单请求费用。

## BUDGET_ADJUSTMENT

原始Ledger和Reservation不覆盖。BudgetService.adjust追加签名整数delta，关联Operation/reservation、来源Evidence、币种、原因、key；原BudgetService.balanceIn计入修正。expectedCost CAS和BEGIN IMMEDIATE防并发覆盖，命令key保证幂等。未知费用先可信结算，不能用adjust释放。新增费用冲突/调整历史/人工确认CLI。详见 [费用修正](BUDGET_ADJUSTMENT.md)。

## SECURITY

新增 `npm run dsh-metering -- preflight <manifest>`，只读校验传入清单：loopback、自定义endpoint一致、Provider/路径/凭证覆盖、项目角色映射、过期撤销、明文key/auth header和unknown/external路径。失败不回显secret。现有鉴权、whitelist、token/body/concurrency/deadline、固定upstream和redirect拒绝继续生效。

边界：预检验证的是显式清单，不是所有Cordis原生配置层/环境/已安装插件的自动发现；inventory_complete是部署方声明，不能证明没有漏报。尚不能阻止任意DSH进程直接创建socket。本阶段没有OS出口控制、Windows Firewall变更或真实用户DSH配置修改。源码/SDK/Fake测试、预检PASS与OS隔离必须分开。

在线npm audit确认现有Zod生产依赖和MCP类型依赖两项高严重性告警。已兼容升级到Zod4.6.7和MCP SDK1.32.2，保留pi-ai1.3.0与官方补丁；此前在线审计0告警，本轮未重跑在线审计。MCP类型peer与源码锁中的1.31.0有此安全修复差异，不声称全部传递依赖与DSH发行版完全一致。

## MIGRATIONS / ARCHITECTURE_CHANGES

仅新增006：model_observations、model_usage_conflicts、budget_adjustments及追加约束；扩展原Operation身份trigger允许新增观察时间，保留请求身份不可变保护。001–005 SQL未改。v5→v6测试保存Project原行与原5条checksum，外键检查通过；用户data内数据库未自动升级。

账本仍是原Account/Reservation/Ledger，correction表只是关联原账的追加修正，不是平行账本。见 [ADR0009](DECISIONS/0009-dsh-chat-metering-lifecycle.md)。npm测试使用开发SDK而生产Core不导入平台SDK。

## UNRESOLVED / NEXT_PHASE

- 完整DSH应用、原生多层配置和所有插件/外部子Agent出口覆盖未验证，状态PARTIAL。
- Messages及未声明参数显式拒绝，不声称兼容全部供应商协议。
- SDK内部重试已关闭；完整DSH恢复插件运行及潜在重复收费策略仍需专项验证。
- 真实Provider核对/远端取消/真实账单未验证；没有OS隔离或直接socket阻断。
- 固定pi-ai版本和补丁保持；Zod/MCP安全修复已应用。真实部署仍需独立依赖和OS审查。

Phase3A先闭合原生配置/插件清单及隔离验证，再进入四角色工作流。真实安装或小额模型测试须另获授权，本阶段没有实施。

## 十二项明确回答

| 问题 | 结论 |
| --- | --- |
| 1. DSH可配置使用Chat Proxy？ | 是，固定schema/source确认，真实patched pi-ai SDK协议验证通过；完整DSH未运行 |
| 2. 否则是否实现Messages？ | 路线A可行，因此未实现；Messages请求明确拒绝 |
| 3. 主/子/Compaction覆盖？ | SDK模拟场景覆盖；完整DSH调度/外部后端未证明，不能全局PASS |
| 4. SDK Retry和后台覆盖？ | SDK重试关闭并验证无隐藏重发；显式retry和辅助请求场景覆盖，完整插件调度未验收 |
| 5. 区分DISPATCHING/ACK/RUNNING？ | 是，持久化节点、时间、ID和崩溃恢复 |
| 6. 获取每调用Provider Usage？ | 是，在Fake Provider原生HTTP返回范围；缺失保留UNKNOWN |
| 7. Project/Role/Task/Attempt费用归属？ | 是，由凭证与当前Attempt绑定，17调用综合核对 |
| 8. 不可查询时保留UNKNOWN？ | 是，不自动重发或释放未知费用 |
| 9. 能防直接绕过Proxy？ | 能拒绝清单中的已知绕过配置；不能阻止任意独立socket或漏报插件 |
| 10. OS出口控制已完成？ | 否，未实施，明确保留为部署验收项 |
| 11. 未安装/连接真实DSH？ | 是，仅下载研究源码、安装独立测试SDK |
| 12. 未调用真实模型API？ | 是，只用Fake Key和本机Fake Provider |

## 本轮复核补充（2026-11-03）

进入工作区时已经存在568项的2C实现；本轮先运行build/typecheck/test核查，没有将现有568项误称为本轮开发前的535项。原535项开发前记录来自保留的phase02c-baseline.log，本轮按测试名称与最终TAP逐一核对，535项全部保留；另保留原2C测试，新增7项。

修复非流式Chat reasoning_content响应及后续回放丢失；Responses无法表达的Chat reasoning历史在发出请求前显式拒绝；修复流式completion ID覆盖HTTP x-request-id；预检与Proxy构造时拒绝可造成角色误归属的重复凭证。7项新增测试均通过。

本轮首次沙箱测试因loopback/junction限制失败。获准环境的首次完整重跑567/568，一项本机TRANSPORT_UNKNOWN；该项针对性重跑通过，最终完整重跑575/575，失败/跳过/取消为0。保留revalidation-tests.log和revalidation-targeted.log，不掩盖中间失败。示例清单CLI预检按设计REJECTED（INVENTORY_INCOMPLETE、INVALID_CREDENTIAL），未将示例当作有效部署凭证。

未修改001–005 Migration，没有执行用户data数据库升级，没有初始化Git或提交。真实DSH/模型/防火墙边界保持原报告所述。
