# Phase 03A-0 — Runtime Security & Egress Readiness Gate

日期：2026-11-04（Asia/Shanghai）。

PHASE：03A-0

STATUS：**PARTIAL**。已交付限定范围的发现、安全评估、持久化门禁及策略预览；无法证明真实 DSH 配置组合、插件/子进程/网络出口的完整性，不能放行真实无人值守部署。未降低标准以获得 PASS。

## BASELINE

开发前 build/typecheck 通过。沙箱内测试出现本机网络限制；获准环境首次完整运行有一个现有时序测试失败（574/575），原样重跑确认 **575/575**。最终按 TAP 测试名称及重复次数核对，原 575 项全部保留，没有删除或跳过。基线日志、失败日志和复跑均保留；不把失败运行计为通过。

## RUNTIME_INVENTORY

实现授权根目录内 JSON、JSONC、YAML 自动发现，保存文件/字段来源、字节 Hash、脱敏观察值、发现时间、文件成员关系和不可变快照。支持宿主显式提供环境变量引用；不读取 process.env 或用户目录。无效、缺失、动态/自定义标签、未知层级、include、fallback 和无界 retry 均留下风险。

固定提交源码确认：bundle → profile → home → argv overlay → telemetry，home 高于 profile。**没有实现原生 Cordis 补丁合并、bundle 自动解析或完整生效值计算**。保留有序观察，数组补丁与未知语义 fail closed；没有以 JSON 深合并冒充 DSH 行为。TOML/.env 只计算指纹并标记不支持。Inventory 完整性固定 SCOPED_ONLY；REAL_RUNTIME assessment 不会 PASS。

## PLUGIN_REGISTRY

统一策略注册声明覆盖 NATIVE_PLUGIN、MCP_SERVER、ACP_AGENT、EXTERNAL_SUBPROCESS、MODEL_PROVIDER、CUSTOM_EXTENSION、UNKNOWN_COMPONENT，以及版本、入口、执行文件、权限、网络/模型访问、Adapter 和验证状态。七类能力显式声明。配置映射和 package/plugin/manifest JSON 可产生组件观察；未知组件不自动注册或信任。

原生 Cordis 插件数组无法完整还原，实际可执行文件/依赖版本尚未验证。Policy 中 VERIFIED 是受信管理员授予的声明，不代表自动运行验证。未建立第二套 AgentProfile/角色/预算系统。

## EXTERNAL_PROCESS

识别配置中的 command/executable/entrypoint、MCP/ACP 子进程及 Codex/Claude/Workbuddy 提示，省略参数中的潜在密钥。无出口声明、未验证的组件与未经授权的 Adapter/Profile 阻止强制模式启动。未枚举实际 OS 进程、继承环境或进程 Socket；ACP 启动不被当作内部调用全部受控的证明。

## EGRESS_INVENTORY

保存已扫描配置中的 HTTP/HTTPS/TCP URL 来源和 Provider 关联；裸 hostname 等无法还原的目标产生 Finding。策略声明准确主机/端口/协议、组件/项目/角色范围、Provider、验证状态及 ALLOW/DENY/REQUIRE_REVIEW。已知 runtime Provider 直连是 CRITICAL；未知出口不加入白名单。

Gateway 付费 Operation 还必须匹配显式 Gateway Provider 授权。外部目标评估要求 HTTPS 和未过期的已批准解析地址。实际 DNS 解析/固定、代理跳转、动态目标与任意 Socket 的完整清单尚未实现；域名声明不等于网络强制。

## SECURITY_ASSESSMENT

支持 PASS/WARNING/BLOCKED/UNKNOWN 以及实时计算的 EXPIRED。绑定项目、runtime profile、快照、策略 Hash/版本、失效标识、豁免 ID 和 TTL。Finding 支持新建、确认、评估后修复、豁免和重新打开，保留追加式审计及 Inventory Evidence 引用。

豁免绑定具体项目/Finding/profile/快照/策略，必须有责任人、原因和最长 24 小时期限；CRITICAL 不允许普通豁免。确认不解除门禁，豁免需要重新评估；STRICT 不接受 WARNING。管理入口仍是受信本地宿主，没有引入身份提供方或签名审批服务。

## SECURITY_GATE

OBSERVE 记录风险并允许；ENFORCE 接受有效 PASS 或有范围的 WARNING；STRICT 仅接受 PASS。持久化边界覆盖 Run ACTIVE、PlanVersion 激活、Task READY、Attempt 创建、Session 创建/恢复、付费 Operation 准备/派发及 Agent dispatch，包含事件消费者及临时 Kernel。

门禁失败回滚业务事务，随后独立持久化 SECURITY_GATE_BLOCKED。已有身份、代际、Adapter、预算和成果门槛继续执行。CLI Worker 注册原 EventEngine 的安全暂停消费者；Inbox 保证重复投递不会重复暂停。暂停不代表外部进程停止，也不释放 UNKNOWN 预算。重新评估后通过原状态机显式恢复。

**未绑定的历史项目保留 OBSERVE 兼容模式**。真实无人值守宿主必须在启动前配置 ENFORCE/STRICT；本阶段没有交付能证明部署绑定完整性的无人值守启动器。直接绕过 AgentFlow 调用 Adapter/创建 Socket 不在此应用层约束内。

## FAIL_CLOSED

Fake 测试经过真实 patched pi-ai SDK → ModelMeteringProxy → ModelGateway → Operation/Evidence/Budget → 本机 Fake Provider。实际停止 Proxy 后 SDK 请求失败，upstream 计数不增加；恢复 Proxy 后未通过门禁的受控调用仍被拒绝。撤销凭证不会生成 Operation；未授权 Provider 在付费准备前被拒绝。UNKNOWN 费用和原预留在恢复后保留，不重复非幂等请求。

未测试真实 DSH 的插件 fallback。配置扫描只发现并阻止已知风险，不修改现有 DSH 配置；任意第三方进程仍可绕开应用层创建 Socket。

## CONFIGURATION_DRIFT

Provider/Profile/插件等文件字节及目录成员变化在执行边界检查；源排序/显式环境映射参与快照指纹；Egress/组件/角色/凭证映射参与策略 Hash。变更创建新快照和失效事件，不覆盖旧快照。失效使用记录身份，避免同毫秒时间戳比较遗漏。

宿主可提交 Proxy/Adapter/Session 健康观察，TTL 最长 60 秒；失败或过期阻止新调用，恢复健康不自动恢复 Assessment。**自动 Timer 探测、实际 Session 查询、Socket 异常收集、进程环境漂移和完整分级响应尚未完成**。门禁 Hash 检查在 SQLite 写事务内执行，有写锁时长代价和检查至发送之间的 TOCTOU 边界。

## OS_EGRESS_POLICY

实现 inspect/generate/validate/preview/verify 接口的 Windows Firewall、Linux nftables 策略预览。计划包含本地 Proxy、Gateway Provider 白名单、runtime 直连拒绝、未知默认拒绝、IPv4/IPv6、全部接口、DNS/重定向处理、Proxy 故障行为、管理员前提与回滚。验证检查已支持的结构和冲突；没有 apply/execute 方法。

**OS 能力始终 NOT_VERIFIED；没有实现或验证真实 Windows/Linux 网络隔离，没有执行防火墙修改。** 输出为可审阅的设计计划，不是可直接部署的完整规则脚本。Windows block 优先级、WFP/loopback 身份匹配，以及 Linux namespace/cgroup/reply 规则均留到 Phase 4 验收。

## FAKE_RUNTIME

新增 **62** 项安全集成测试：限定目录发现、格式/动态输入、环境引用、来源顺序、未知组件/进程/manifest、脱敏、文件及策略漂移、Assessment/Heartbeat/豁免过期、三模式、核心/Attempt/Session/Gateway 门禁、事件消费暂停/恢复、真实 Proxy 停止/重启与 UNKNOWN 保留、策略预览、旧库升级、Finding 生命周期及只读 CLI。原 SDK/Provider/Operation 故障测试全部保留。没有把 Fake Runtime 当作真实 DSH。

## SECURITY

只读取明确授权的测试根和项目源码；无全盘扫描、Cookie/密码库访问、配置上传、密钥原文入库或 Evidence、真实 DSH/模型连接。目录链接拒绝，扫描/解析有边界，错误回显固定化。策略允许列表来自受信宿主，未知组件不会自动信任。新增精确依赖 jsonc-parser 3.3.1、yaml 2.9.1；初选 YAML 版本发现漏洞后已替换，最终 npm audit 为 0 已知漏洞。

## MIGRATIONS

仅新增 **007-runtime-security**：runtime_security_records（追加式）及 runtime_security_bindings。001–006 文件未修改；006→007 升级测试保留原 Migration checksum，现有 Migration 防漂移测试继续通过。复用现有 events/outbox/inbox 和事务，不复制领域预算/操作。项目级安全 Evidence 使用不可变审计记录及文件 Hash；现有 EvidenceService 需要 Attempt，不为预启动评估伪造 Attempt。

## TESTS

最终 **637/637 通过，失败 0，跳过 0，取消 0**。build 通过（npm test 首先执行 build），typecheck 通过。完整测试名称比对：575 项基线全部存在，新增 62 项。

可复核文件：

- `.test-data/phase03a/verification.json`：计数、基线保留比对和能力边界。
- `.test-data/phase03a/baseline.tap`、`baseline-retry.log`：575 项基线。
- `.test-data/phase03a-baseline.log`：较早的 574/575 时序失败记录。
- `.test-data/phase03a/final-tests.log`、`.test-data/latest-tests.tap`：最终完整测试。
- `.test-data/phase03a/typecheck.log`、`dependency-audit.json`。
- `.test-data/phase03a/source-manifest.json` 及源码只读副本：固定提交研究依据。

## ARCHITECTURE_CHANGES

新增 [ADR 0010](DECISIONS/0010-runtime-security-gate.md)。独立 Runtime Security 复用原执行/事件系统；SQLite 写边界作门禁后备，追加审计记录记录预 Attempt 决策，OS 平台只生成预览。11 份指定文档及 README、docs 索引、ROADMAP 已更新。

## UNRESOLVED

1. Cordis 补丁算法、bundle/plugin 解析、原生配置生效值与全部层级自动组合。
2. TOML/.env、动态脚本及 include 的完整安全解析；实际 launch environment 覆盖。
3. 原生插件所有 schema、版本/可执行文件校验、真实进程/继承权限/Socket 完整发现。
4. Timer 驱动主动 Proxy/Adapter/Session 探测、持续后台扫描、异常网络遥测和分级自动处置。
5. 实际 DNS/IP 固定与变更、重定向/代理/全部接口强制控制及部署可执行 OS 规则。
6. 独立宿主强制配置绑定、真实操作者身份审批和 OS 权限边界。
7. 原生 DSH Proxy 故障/fallback、外部 Agent 直连及真实模型部署验证。
8. CLI 审计与发现有只读命令，但 configure/assess/heartbeat/exception 本身是显式写入，尚无每项对应的通用 dry-run 选项。

这些缺口不能由 inventory_complete、显式注册 VERIFIED 或 Fake 测试填补，因此阶段保持 PARTIAL。

## 必须回答的十二项

| 问题 | 结论 |
| --- | --- |
| 1. 指定目录自动发现 DSH 多层配置？ | 部分：文件发现和源码顺序已支持；完整原生补丁合并与生效配置没有完成。 |
| 2. 已登记与未知插件？ | 声明范围内可以；原生插件全面发现尚未证明。 |
| 3. 外部子进程？ | 可识别配置声明，未实现 OS 进程完整枚举。 |
| 4. 完整网络出口清单？ | 不能证明；仅已扫描配置和策略声明范围。 |
| 5. 已知配置中的 Provider 直连？ | 可以，生成 CRITICAL Finding。 |
| 6. 阻止未通过门禁的无人值守任务？ | 已绑定 ENFORCE/STRICT 的 AgentFlow 控制路径可以；历史 OBSERVE 和外部绕行不能视为受控。 |
| 7. Proxy 故障阻止受控调用直连 fallback？ | Fake SDK/Proxy/Gateway 链路已验证；真实 DSH 和任意 Socket 未验证。 |
| 8. 运行中配置漂移？ | 可发现已授权文件/策略变化；独立进程环境及完整主动监控尚未完成。 |
| 9. 已实现 Windows/Linux OS 隔离？ | 没有，仅预览与结构验证，NOT_VERIFIED。 |
| 10. 执行过真实防火墙修改？ | 没有。 |
| 11. 仍未安装/连接真实 DSH？ | 是。只读取固定提交源码，运行独立 Fake Peer/SDK。 |
| 12. 仍未调用真实模型 API？ | 是。模型请求仅到本机 Fake Provider。 |

## NEXT_PHASE

建议先补齐上述发现、组合和监控缺口，再确认 Phase 3A-1 的真实开发放行边界。未来 Project Manager/Planner/Builder/Reviewer 必须复用原 AgentProfile、ModelRegistry、Role Routing、安全门禁、Budget、Evidence 和 EventEngine。本阶段没有开发四类 Agent 或完整夜间系统。OS 部署及真实网络阻断验收仍留 Phase 4，需独立部署授权与真实证据。
