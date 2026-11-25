# Phase 03A-0.2 Interface Contract

2026-11-04。Stage A 已由 A/B/C/D 四角色只读调查完成，733项基线通过。工作区没有.git，使用文件所有权而非初始化仓库。受并发容量约束，A/B/C先并行调查，释放槽位后D调查；StageB A/B/C并行实现，D在释放槽位后只读审查，主Agent统一集成。

## 公共事实与状态

所有发现复用原Inventory、ComponentRegistration、Finding和Evidence/审计机制，不建第二Registry。公共RequirementReport由主Agent维护，name为CONFIGURATION_COMPLETENESS、PACKAGE_RESOLUTION_COMPLETENESS、PLUGIN_SCHEMA_VALIDATION、PLUGIN_PERMISSION_VALIDATION、PROVIDER_DECLARATION_CONSISTENCY、HOST_ASSEMBLY_VERIFICATION；status为VERIFIED/PARTIAL/BLOCKED/UNKNOWN。必需项仅VERIFIED放行；UNKNOWN不被其他PASS抵消。报告绑定同一Inventory ID、resolution fingerprint、policy/routing/credential Hash以及Host Instance，禁止拼接不同快照报告。

A接口：SafePackageResolver.resolve({specifier,anchors,mode,conditions?,lockfile?})返回实际入口/版本/真实路径/文件Hash/锁证据及未知原因。RuntimeConfigurationCompleteness(authorizedRoots).resolve(input)扩展既有EffectiveRuntimeConfiguration，新增package_resolutions、configuration_status、package_status。RuntimeResolvedConfigurationSnapshot是未来Host提供的动态值契约，静态扫描不执行JS。

B接口：PluginPermissionValidator.validate(input)返回现有Finding[]、schema_status、capabilities、verification_status、fingerprint和STATIC_DECLARATION_CONSISTENCY范围。输入关联既有PluginObservation、effective configuration、明确的data-only schema/declaration、ComponentRegistration、实际ModelRegistry/Role/Credential/Egress/Process证据。可增加批量适配器但不另存Provider或插件清单。JSON Schema使用已有成熟验证引擎，外部ref不自动联网。

C接口：HostAssemblyVerifier.verify(RuntimeHostGraph)检查实际对象连接，返回HostAssemblyProof。图含hostInstanceId/projectId/runtimeProfileId、mode MODEL_ONLY/AGENT_EXECUTION、scope FAKE_HOST/CONTROLLED_HOST、components、healthConsumer、实际recoveryHooks和probeBindings。Graph只由受信Composition Root生成，CLI不得凭JSON注册对象或回调。

MODEL_ONLY要求原控制/执行/模型/安全/config/package/plugin/process/health/routing/credential组件；Agent/ACP/Session/Context明确为可选且不允许执行Agent边界。AGENT_EXECUTION追加实际Agent Registry、Orchestrator、Adapter、ACP和当前可用Context assembly端口；不存在的Context不能用空对象代替。main提供EventEngine.hasRecoveryHook及必要只读绑定诊断。

## Proof与门禁

主Agent拥有实际composeRuntimeHost、持久化与live guard。每个UNATTENDED context均要求Host proof，无历史或FIXTURE豁免。Proof绑定live host instance与图指纹；仅持久化JSON不构成有效Host。核心门禁和Permit签发/消费都复核，重启必须重建并重新证明，撤销组件立即拒绝。MODEL_ONLY proof不能允许AGENT_SESSION_CREATE/AGENT_DISPATCH。

旧733测试名称和断言保留。仅可将旧secureRuntime等测试装配helper迁移到实际root，不得降低旧断言或通过数据库直写制造proof通过。旧迁移001–008文件字节不变，优先复用runtime_security_records/context，仅确需新表时主Agent增加009。

## 文件所有权

- 主Agent：公共模型、接口文档、composition root、CLI、共享门禁/Permit/Assessment、Event诊断接口、数据库、通用fixture集成、README/索引/ROADMAP、最终报告。
- A：configuration-completeness.ts、package-resolver.ts、cordis-resolver.ts、必要的authorized-files.ts、新runtime-completeness.test.ts、CONFIGURATION_AND_PACKAGE_RESOLUTION.md、固定源码研究副本。
- B：plugin-permissions.ts、新plugin-permissions.test.ts、PLUGIN_CAPABILITY_AND_PERMISSION_VALIDATION.md。
- C：host-assembly.ts、新host-assembly.test.ts、HOST_ASSEMBLY_AND_LIFECYCLE.md、HOST_ASSEMBLY_VERIFICATION.md、FAKE_HOST_HARNESS.md。
- D：只读审查，独立报告；不修改功能文件。

子Agent不得修改main拥有的文件。接口变更先发消息，由主Agent裁定。不同模块的本地适配类型可按此约定实现，后续不得单方面更改跨模块契约。

## 验证与边界

必须新增配置/包、Schema/权限、对象装配、入口旁路、重启、Dry-run测试；最终使用实际root串起配置→包→插件→Inventory→Assembly→Assessment→Contract→Gate→Permit→Fake Provider及Evidence/Budget。所有未知来源仍UNKNOWN。真实DSH、动态JS、真实模型、防火墙和OS强制不在本阶段验证范围。
