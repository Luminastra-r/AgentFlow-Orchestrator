# Phase 03A-0.2 — Runtime Completeness & Host Assembly Proof

日期：2026-11-05（Asia/Shanghai）。

PHASE：03A-0.2

STATUS：**PARTIAL**。受支持的静态配置/包解析、插件声明一致性和 MODEL_ONLY 实际宿主组装链已实现；Fake Host 通过真实业务服务串通模型调用。任意插件业务配置的权限语义、动态配置、完整 Agent/Context 装配及真实 DSH 部署仍未证明。这些输入继续 UNKNOWN/BLOCKED，不通过降低条件获取 PASS。

## BASELINE

阶段开始原733/733测试通过。最终按TAP名称及重复次数核对原733项，测试结果和机器可读证据见TESTS。原24个测试源文件中23个字节未变；runtime-authorization.test.ts仅将既有Launcher测试装配切换为实际root Worker并移除无用import，名称和断言保留。公共secureRuntime fixture迁移到真实Composition Root，不直接写数据库伪造装配成功。

## MULTI_AGENT

实际使用配置、插件权限、Host装配、独立审查四个角色，以及主协调者；后续用CLI集成、Fake端到端、独立最终复审三个专项角色补齐Stage C。无.git，使用文件所有权隔离。Stage A先只读调查和公共契约，Stage B模块并行实现、D只读审查，Stage C主Agent统一root/共享安全接口/CLI/回归。原D最后复审遇到额度中断，由独立新角色完成最终源码复审，未将中断记为通过。细节见[协作记录](PHASE_03A_0_2_MULTI_AGENT_INTEGRATION.md)和[独立审查](PHASE_03A_0_2_SECURITY_AUDIT.md)。

## CONFIGURATION

唯一DSH依据为ce7073d51254c26cd63b22a60835b8f948deb447，复用11份已验证源码和20项原补丁Golden，新增同提交3份Profile/Bundle源码。继续使用原生applyEntryPatches纯算法；跨层补丁先展平再组合，不使用deep merge。支持Bundle/Profile/Home/argv、嵌套include及循环/深度限制、确切旧headless元组迁移、移除退役Bundle、非空telemetry opt-out和原生JSON_SCHEMA YAML边界。环境只来自明确授权输入，不读取整个process.env。

js-yaml使用已审计修补版本4.3.2，区别于固定源码的原始依赖版本；只声称支持范围内的语义对照，不声称安装了完整DSH运行环境。任意JS不执行；RuntimeResolvedConfigurationSnapshot是未来可信Host动态观察接口，未提供快照不推断动态值。

## PACKAGE_RESOLUTION

SafePackageResolver检查manifest、实际入口、type、Hash、依赖和锁证据，支持pnpm9 importer及peer suffix、npm lock、授权workspace/link/symlink、相对ESM文件、require扩展/index、条件exports顺序/模式/子路径。匹配null终止该条件分支，不落回default。读取记录规范真实路径，授权时重新解析冻结的原生输入，识别链接重指向及更早搜索路径新增包。

缺包、缺入口、锁版本不符、越界、不支持loader/peer图等保持UNKNOWN/PARTIAL/BLOCKED。未执行插件代码，未凭main单字段声明全部解析成功。支持范围和53项配置/包定向验证见[解析说明](CONFIGURATION_AND_PACKAGE_RESOLUTION.md)。

## PLUGIN_SCHEMA

使用Ajv8.20.0严格data-only JSON Schema验证，拒绝外部ref、函数、accessor、循环和无界资源。读取明确授权Schema/声明文件，关联实际PluginObservation、manifest/入口Hash及同一Inventory；缺失或动态Schema不通过，不执行导出的Schema函数。复用原Finding，没有第二套Plugin Registry。

## PLUGIN_PERMISSION

支持MODEL_ACCESS、NETWORK_ACCESS、FILESYSTEM_READ/WRITE、PROCESS_EXECUTION、ENVIRONMENT_ACCESS、MCP_ACCESS、ACP_ACCESS、EXTERNAL_PROVIDER_ACCESS，比较声明、有效capability、注册、策略和显式观察证据。细分主机/端口/协议、路径根、进程/参数约束Hash、角色/Profile等。声明冲突不取权限并集，DENY/REQUIRE_REVIEW优先于ALLOW。

实际root目前只对明确的config.capabilities字段有可信的有效权限映射。额外任意业务字段，即便宽松Schema接受，也产生PLUGIN_EFFECTIVE_CONFIGURATION_SEMANTICS_UNKNOWN。省略effective capabilities保留UNKNOWN，显式空数组才表示范围内的空能力声明。重复激活同名插件在逐实例身份映射完成前BLOCKED；禁用条目/group不能遮蔽活动叶子。VERIFIED只表示STATIC_DECLARATION_CONSISTENCY，不代表插件行为或OS权限受强制约束。

## PROVIDER_CONSISTENCY

原生和受控JSON入口共用实际Gateway Provider/Profile/Role/Egress策略核对，缺实际出口授权阻止证明，检查协议、端口、项目、组件、角色及否定规则。模型capability证据来自实际Proxy闭包凭据的安全复制绑定及mapping fingerprint；联合声明与effective模型scope核对准确project/role/profile/provider/model，不使用全部启用Profile冒充凭据白名单。映射/撤销/过期变更参与live指纹。

无插件的受控AgentFlow JSON-only模型宿主有独立严格识别边界，只接受明确Provider→本地Proxy→实际Profile映射；这不代表Cordis配置或任意插件已完成验证。任何未知可执行资产不能使用该路径取得证明。

## HOST_ASSEMBLY

composeRuntimeHost组装实际Core、SQLite、Kernel、Evidence、Attempt、Budget、ExecutionGate、EventEngine/Worker/Registry、Gateway/Provider/Proxy、配置/包/插件验证、进程发现、健康监控、Contract和Launcher。HostAssemblyVerifier比较真实对象身份、数据库连接、Provider实现、transport fence、credential resolver、Usage Journal、消费者/Recovery/Probe注册关系。仅代码存在或JSON布尔清单无法证明装配。

MODEL_ONLY明确披露缺失Agent/ACP/Context，只允许当前模型边界；AGENT_EXECUTION追加真实组件，缺失则阻止，不用空对象补齐。付费AGENT_DISPATCH仍按Agent边界拒绝MODEL_ONLY授权。六项必需报告全部VERIFIED才允许对应范围运行，UNKNOWN不被其他成功项抵消。

## HOST_LIFECYCLE

构造root不启动Worker或调用模型；先完成配置/包/插件/Inventory和对象装配，注册健康consumer及恢复hook，实际健康初始化，再Assessment/Contract/Launcher。监控控制面可先恢复健康，付费Worker后启用。健康consumer使用可信工厂身份，不能仅改名字成为HEALTH_ONLY。

Proof绑定本次host instance和实际依赖指纹。撤销、替换、配置漂移或shutdown失效；重启重新装配和证明，历史JSON不能恢复权限。同一配置重复prepare复用实际持久化Inventory。UNKNOWN Operation保留原占用，不因Host恢复而重发。当前同库多个独立项目root各自Worker不受支持，会安全拒绝；跨项目共享root留后续设计。

## UNATTENDED

Contract强制host_assembly_proof_id，绑定Inventory、Assessment、Policy、Routing、Credential版本及有效期。所有已标记UNATTENDED上下文都要求同一当前live root，没有历史/FIXTURE豁免。Core/Attempt/Session/Operation/Gateway/Worker继续使用原门禁；Worker必须属于已证明的EventEngine。缺必需组件时即使持久化Assessment曾PASS也拒绝。交互项目保留现有兼容行为。

Permit在预算预留后签发，实际HTTP发送前复核并CAS单次消费；直接通用付费Adapter不能绕过Gateway发送栅栏。消费与Socket发送仍非原子，不能等同OS隔离。

## FAKE_HOST

实际root通过原生配置→包→Schema/权限→Inventory→Host proof→持久健康job/Probe→Assessment PASS→Contract→Launcher/Worker→新Attempt→Gateway/Permit→loopback HTTP Fake Provider→Usage Evidence/Budget结算。无直接写组件成功状态；使用真实应用服务和HTTP Adapter。缺失最终Usage保留UNKNOWN及预算占用，恢复不重发。装配缺失、重复Provider、Probe/Hook/Consumer缺失、插件未知/配置歧义、Provider策略否定、组件撤销、旧Proof、付费Agent边界等有回归。

## DRY_RUN

新增package-inspect、plugin-inspect、plugin-permissions、host-verify/report/preflight，保留flat命令调用。配置resolve/explain使用增强解析器。Host预览在源库只读复制的内存库和内存Evidence重建真实root，不启动监听、Worker、进程发现或网络探测；即使对象图VERIFIED，readiness仍UNKNOWN/would_start:false。持久报告明确live_host_verified:false。

跨进程独立CLI不能继承live authority；unattended dry-run仅检查结构并返回LIVE_HOST_REASSEMBLY_REQUIRED，非dry-run启动安全拒绝。实际执行使用应用进程同一root的launcher。无修改源数据库、正式事件、配置、防火墙或真实模型调用。详见[CLI](RUNTIME_HOST_CLI.md)。

## TESTS

**838/838 PASS，失败0、取消0、跳过0；新增105项。build和typecheck均通过。** 原733项TAP名称及重复次数全部保留，缺失0。新增数量：配置/包17、Schema/权限38、Host装配29、CLI4、实际Host业务链17。原20项补丁Golden继续通过。

首次沙箱完整运行受到localhost fetch/junction权限限制并中止，保留integration-tests.log，不计为通过。获准环境首次完整回归837/838，唯一失败为原有取消确认时序用例（CANCEL_UNKNOWN/CANCEL_CONFIRMED），失败证据保留final-tests.log及final-first.tap。原样重跑全部838/838通过，没有修改该用例或断言。最终日志final-retry-tests.log，最终TAP为final.tap，机器核对verification.json；build/typecheck日志为final-build.log/final-typecheck.log，均位于.test-data/phase03a02。

新增依赖Ajv8.20.0、js-yaml4.3.2及类型声明。在线审计最初因依赖元数据外发被自动审批拒绝；用户明确授权后重做npm audit，**已知漏洞0（info/low/moderate/high/critical均0）**，证据final-dependency-audit-network.json。此结果是审计时点的已知漏洞快照，不替代未来依赖维护。

## MIGRATIONS

未新增009。复用runtime_security_records、Inventory、Assessment、Finding、execution contexts、Permit、Monitor Job和原事件/预算/证据表。001–008全部SHA-256与阶段开始快照一致；旧库升级和checksum保护测试保留。新增Contract字段存既有JSON，不修改原迁移。

## ARCHITECTURE_CHANGES

新增[ADR0012](DECISIONS/0012-runtime-completeness-host-proof.md)：统一实际Composition Root、六项必需报告、live Host proof及限定执行模式。沿用模块化单体和现有Registry/EventEngine，不引入第二套调度器或预算系统。

## UNRESOLVED

任意插件业务配置到能力的通用可信映射、重复插件逐实例配置身份、动态JS/自定义loader与复杂peer图仍未证明。完整Agent/ACP/Session/Context实际装配、真实Windows/Linux进程覆盖和网络隔离、远端Session健康、账单核对及自动归档留后续。独立CLI只做预览，生产生命周期由嵌入式应用root承担；单库多项目共享Worker尚未设计。没有安装/连接真实DSH，没有真实模型费用。

## 必须回答的十六项

| 问题 | 回答 |
| --- | --- |
| 1. 完整复现固定Commit支持范围配置语义？ | 已验证声明支持的静态补丁/层级/YAML子集；任意动态配置没有完整复现。 |
| 2. 嵌套配置和Profile迁移？ | 支持有界include/循环检查及固定源码的确切迁移规则。 |
| 3. 实际pnpm依赖？ | 支持pnpm9已观察importer/版本/link证据；未证明真实DSH全部依赖图。 |
| 4. 条件exports和链接包？ | 支持并有Node对照/授权链接回归；自定义loader不推断。 |
| 5. Plugin Schema？ | 支持严格data-only JSON Schema；执行型Schema UNKNOWN。 |
| 6. Plugin权限冲突？ | 支持九类细分scope及声明/有效证据冲突；未建模业务字段UNKNOWN。 |
| 7. Plugin/Provider一致性？ | 支持实际Registry/Role/Proxy凭据/Egress证据范围；未知出口不放行。 |
| 8. Host Composition Root完整？ | MODEL_ONLY实际对象图已证明；完整Agent/真实DSH Host尚未证明。 |
| 9. Timer/Worker/Recovery/Probe注册？ | 实际对象及持久consumer检查，并有真实健康job/业务Worker验证。 |
| 10. Host proof绑定Contract？ | 是，强制Proof ID、当前实例及同源版本，持久JSON不足以授权。 |
| 11. 缺组件阻止无人值守？ | 是，live复核拒绝缺失、撤销、替换、过期及UNKNOWN必需项。 |
| 12. Fake Host端到端？ | 是，实际root和本机HTTP Fake完成Usage/Evidence/Budget链。 |
| 13. 动态配置UNKNOWN仍存在？ | 是，不执行任意JS，不将未来snapshot接口当作已观测证据。 |
| 14. 真实DSH Host验证？ | 否。 |
| 15. OS网络隔离完成？ | 否，仍NOT_VERIFIED。 |
| 16. 没有真实模型API调用？ | 是，仅本机Fake Provider。 |

## NEXT_PHASE

Phase3A-1可在限定应用范围推进PM/Planner/Builder/Reviewer的Role Contract、Context Architecture/Assembly、Handoff、Role Permission与现有路由衔接；本阶段没有提前开发这些模块。全部复用Agent/Profile/Model Registry、Gate、Permit、Budget、Evidence、EventEngine和Health Monitor。真实无人值守运行仍等待Phase4独立部署安全验收。
