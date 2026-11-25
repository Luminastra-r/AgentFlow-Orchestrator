# Phase 03A-0.1 — Runtime Discovery & Monitoring Hardening

日期：2026-11-04（Asia/Shanghai）

PHASE：03A-0.1

STATUS：**PARTIAL**。已补齐静态配置兼容、进程发现端口、主动健康 Worker、无人值守 Contract、发送前 Permit 和 Dry-run；完整原生包/动态配置/运行时验证仍未闭合，不能以测试通过替代全部退出条件。

## BASELINE

开发前 build/typecheck 通过。首次637项运行出现原取消时序测试波动，日志保留；原样重跑637/637通过。最终按TAP名称及重复次数核对，原637项全部保留，没有删除、改名或跳过。旧Migration007升级测试仅将总版本断言更新为 migrations.length，保留场景和名称，以兼容008。

## CORDIS_RESOLVER

研究固定Commit ce7073d51254c26cd63b22a60835b8f948deb447，先定位上一阶段副本，再下载同一提交的 vendor/include、app-boot、launch-environment、Bundle和测试源码。11份下载文件经Git blob SHA-1与固定提交tree对照一致，另保留SHA-256 manifest。GitHub连接器首次中断后使用固定URL只读下载，没有换版本或安装DSH。

20项Golden将兼容实现与固定源码原样纯函数对照：浅层字段覆盖、整体config替换、root/group append、后续补丁定位新增行、嵌套group、空值、null、重复ID、disabled、缺失目标/name不匹配、旧索引行为。原生没有独立数组/字段删除操作符，没有发明deep merge或JSON Patch语义。

支持Bundle→Profile→Home→argv覆盖；Bundle按安装anchor优先，静态manifest读取。Home高于Profile。宿主明确提供环境名称及值/ENV文件，Node parseEnv与bootstrap限制依据源码；不展开整个process.env，不执行动态JS。JSON/YAML支持，未为非原生TOML增加依赖。

尚未完整实现嵌套include/循环、官方Profile迁移归一化、telemetry推导、全部runtime package resolution和YAML原生方言边界。未知语义保持PARTIAL/UNKNOWN，不声称全面复现。

## EFFECTIVE_CONFIGURATION

输出effective_config、sources、字段/替换trace、覆盖来源、未知项、Hash与完整性。支持范围内可还原Bundle/Profile/Home/argv静态结果并追溯；快照不包含密钥原文。COMPLETE_FOR_PINNED_VERSION明确限于STATIC_PATCH_COMPOSITION，不表示插件Schema、真实进程或动态运行全部验证。

## PLUGIN_DISCOVERY

读取Bundle ID/版本/依赖/manifest Hash/补丁入口，最终entry/group树中的激活插件关联原Registry。记录package/version、entrypoint、manifest/入口Hash、依赖、lock来源。Missing manifest/version/入口、越权和npm lock精确版本冲突保持UNKNOWN，不自动信任。

原生插件可发现；MCP/ACP/命令类有名称分类提示，但不是所有插件Schema的语义识别。Schema/权限默认UNKNOWN；完整pnpm锁解析、链接包、条件exports、相对文件插件及动态依赖尚未完成，不能仅凭manifest或文件Hash标RUNTIME_VERIFIED。

## PROCESS_DISCOVERY

实现Windows定向PID/PPID CIM与Linux授权/proc Adapter；不全机枚举、不读其他进程环境。Windows/Linux本轮均主要用Fake系统接口验证，没有宣称两种真实OS完整验收。

ManagedProcessDiscovery接受明确root/Adapter onSpawn回执，发现已知后代及孤儿、退出、重新归属、PID复用。身份结合启动标识/tree/generation；Linux另含boot ID。只读取显式允许、规范且非链接的执行文件Hash；无法取版本或权限信息保留null/UNKNOWN。命令行省略。区分CONFIG_DECLARED、PROCESS_OBSERVED和PROCESS_TREE_OBSERVED；未升级真实DSH为RUNTIME_VERIFIED。

## HEALTH_MONITOR

复用原Timer/EventEngine/Inbox/Recovery/EventWorker。Timer consumer同事务入job及ready事件，异步RuntimeMonitorWorker在事务外执行有超时/并发限制的Probe；最多3次中断claim，带lease/token，恢复时重建Timer，dedupe/Inbox防重复。恢复/自动Worker测试通过。已修复Timer先触发、job稍后入队造成漏唤醒的问题。

Proxy提供真实本地只读/healthz，不产生模型请求；Gateway检查模块；Adapter和Session使用显式可选探测接口；没有REMOTE_QUERY能力的DSH Session返回UNKNOWN，不能用本地记录伪造健康。Process查授权身份，Budget读现有预留，Assessment看原门禁。数据过期计算EXPIRED，恢复追加一次过期事件；健康恢复不恢复Assessment/Contract。

宿主必须显式装配目标和Probe；默认CLI Worker没有自动注册真实DSH健康监控。不合作的Probe无法强制终止，但跨批次并发槽保持占用，阻止无限放大。真实Adapter探测能力及完整进程树监控装配仍待真实部署。

## CONFIGURATION_DRIFT

watch仅作提示，Timer DRIFT Probe定期重新解析/Hash，重启重扫；保留执行前复核。插件JS入口Hash变化也会产生新配置/Inventory。分类覆盖配置/Provider、插件新增/删除/版本、进程新增/退出/未知；policy/credential更新沿用原失效机制。security generation以失效历史计数表示，旧Contract/Permit失效。

Provider分类较保守，详细字段级语义差异、完整分级响应、未知动态包/进程环境及Socket遥测仍不完整。原事件暂停机制不等于杀进程，不清除未知费用。重新评估后仍显式恢复。

## UNATTENDED_RUNTIME

独立runtime_execution_contexts持久化UNATTENDED意图和Contract。已标记项目缺Contract、OBSERVE、过期或失配时不能启动。默认STRICT；ENFORCE必须有明确责任人、原因、项目范围及覆盖Contract期限的授权。CRITICAL不放行。

Contract绑定项目/Profile、Inventory/Assessment、policy/routing/credential版本与有效期、策略Hash和generation。复用核心SQLite门禁覆盖Run/Plan/READY/Attempt/Session创建恢复/Agent派发/付费准备派发，Worker启动也检查。仅健康和暂停专用registry允许恢复健康控制面。

Launcher复用Core激活批准Plan/Run及原Worker；CLI有unattended-preflight/launch。测试覆盖缺失/OBSERVE/STRICT/ENFORCE、核心非CLI、直接Worker及Session恢复。未标记历史交互项目兼容不变；宿主必须明确声明无人值守意图，不能从一个通用旧调用推断意图。启动时对完整ModelRegistry/运行包的装配证明尚未完成，实际routing Hash在Gateway发送链路复核。

## SECURITY_PERMIT

预算预留成功后签发5秒Permit，绑定Operation/Attempt/Task/Run、Assessment/Inventory、策略/generation、Provider/Profile、credential ID、request/routing/transport Hash和nonce。签发复核持久化request/当前Attempt/计划/预算；HttpProvider在fetch前再次复核并事务CAS消费，随后才发送。凭证guard、配置/策略漂移、过期、重放、传输或角色/请求失配均拒绝。

严格无人值守真实HTTP到Fake Provider测试通过；通用OperationAdapter不能绕过Gateway发送钩子，无人值守付费直接派发会拒绝。缺少transport fence的自定义Provider不能用于UNATTENDED。交互式兼容调用也经Gateway Permit，scope明确为INTERACTIVE_OBSERVE。

重启只inspect/reconcile，不重新签发同Operation；UNKNOWN Usage保留原预留，不盲重发。新授权测试包含同数据库authority重建和故障注入，不能将它们全部称为真实进程崩溃实验；原真实进程崩溃/Operation恢复测试仍保留。

消费与Socket发送不是一个原子事务；仍存在消费之后的调度/配置/网络竞态。Permit只能缩小TOCTOU，不能代替OS出口隔离。受信宿主/Adapter恶意伪造能力不在本应用控制面威胁边界内。

## DRY_RUN

所有适合的CLI写命令支持--dry-run：源库只读打开，在独立内存库运行同一服务。configure/assess/heartbeat/exception/scan-save/drift-reconcile不改变源库事件或状态；health只输出计划，不网络探测；process只显示范围；unattended-launch不启动Worker。新增config-resolve/explain、process-tree、health-check/status、unattended-preflight/require/launch、permit-inspect等flat命令。原CLI继续可用。

Dry-run验证原事件/Assessment/审计计数未改变；源连接为readOnly，内存副本可丢弃。没有配置文件修改、Agent启动、模型费用或防火墙动作。

## SECURITY

仅授权目录、PID及必要的Linux boot metadata；拒绝链接/越界和过大输入；密钥/参数脱敏或省略。所有模型网络仅本机Fake服务。未安装/连接真实DSH，未调用真实GPT/DeepSeek，未修改现有DSH配置或防火墙，未开发四类Agent。

历史默认保留，不删除UNKNOWN成本或引用记录。文档给出30天冷归档建议、至少一年审计和活跃引用保留；自动归档/压缩/安全删除工具尚未实现，规模化长期运行仍需补齐。

## TESTS

**733/733通过，失败0、跳过0、取消0；新增96项，原637项名称/次数全部保留。build和typecheck通过。**

证据：.test-data/phase03a01/verification.json、baseline.tap、baseline-retry.log、final-tests.log、typecheck.log、source-manifest.json、migration-baseline.json；完整最终TAP为.test-data/latest-tests.tap。初始失败及开发中Worker失败没有计为通过，保留的定向日志说明修复结果。

## MIGRATIONS

新增008-runtime-hardening：runtime_execution_contexts、security_execution_permits、runtime_monitor_jobs。复用007的security records/bindings及原Event/Budget/Operation/Attempt；001–007字节Hash全未改变。007→008升级及所有原Migration防漂移测试通过。

## ARCHITECTURE_CHANGES

新增ADR0011。保持当前单包结构，使用src/application/runtime-discovery和infrastructure/runtime-discovery，不创建第二套packages/core或Registry。原事件引擎增加受控Recovery hook；Core增加事务内健康ready信号，Provider端口增加最终发送钩子能力。12份指定文档及README/索引/ROADMAP已交付。

## UNRESOLVED

1. 完整嵌套include、官方Profile迁移归一化、telemetry与动态表达式；YAML边界方言的全面Golden对照。
2. 完整pnpm/条件exports/链接包/相对插件入口、原生Schema/权限及Provider声明一致性验证。
3. 真实Windows/Linux进程权限/版本/全部后代覆盖、可信操作者身份和宿主自动恢复装配。
4. 启动时完整Registry/Provider/组件装配证明，所有入口外的受信宿主误用风险；未标记交互调用不能自动推断无人值守意图。
5. 完整分级漂移响应、Socket遥测及自动归档清理。
6. OS网络强制、真实DSH/远端Session/实际Provider部署验证。

这些不是Fake测试可以填补的证据。尤其完整原生解析和启动装配条件尚未满足，因此保持PARTIAL，不降低验收标准。

## 必须回答的十六项

| 项目 | 回答 |
| --- | --- |
| 1. 准确实现固定Commit补丁语义？ | applyEntryPatches静态纯算法已源码/20项Golden验证；完整解析器方言/动态语义尚未全部复现。 |
| 2. 还原Bundle/Profile/Home/argv最终值？ | 支持的静态配置可还原并追溯；复杂原生运行解析仍PARTIAL。 |
| 3. 自动发现原生Plugin/Bundle？ | 可以观察entry树/manifest/入口Hash；完整Schema和动态包未完成。 |
| 4. AgentFlow管理外部进程树？ | 提供授权root/后代Adapter与Fake验证；完整真实双OS验收未完成。 |
| 5. 区分配置声明与实际观察？ | 是，明确CONFIG_DECLARED/PROCESS_OBSERVED/PROCESS_TREE_OBSERVED；不伪造RUNTIME_VERIFIED。 |
| 6. Timer主动探测？ | 已实现，复用现有Timer/Inbox/Worker。 |
| 7. 发现Proxy/Adapter/Session/Process异常？ | 支持已装配Probe；无可靠Session能力返回UNKNOWN。 |
| 8. 重启恢复健康检查？ | 持久化job/lease/token和Timer恢复已验证；真实宿主Probe装配仍需部署验收。 |
| 9. 无人值守强制STRICT？ | 默认STRICT，显式限域ENFORCE授权例外；已标记UNATTENDED不能继承OBSERVE。 |
| 10. 全部核心启动/付费入口？ | 已覆盖当前SQLite控制路径和Gateway发送、直接Worker/Session恢复；完整宿主装配证明仍PARTIAL。 |
| 11. 一次性Permit及漂移撤销？ | 已实现并验证CAS单次消费、TTL、generation与来源变化拒绝。 |
| 12. TOCTOU缩小并说明风险？ | 是；数据库消费与Socket发送仍非原子，不能宣称绝对隔离。 |
| 13. Dry-run无持久化/外部副作用？ | 所测业务服务/CLI已证明；健康dry-run不发探测。 |
| 14. 真实Windows/Linux网络隔离？ | 没有，仍NOT_VERIFIED。 |
| 15. 仍未安装/连接真实DSH？ | 是；只读源码与Fake Peer/SDK。 |
| 16. 仍未调用真实模型？ | 是；全部模型请求为loopback Fake Provider。 |

## NEXT_PHASE

先关闭完整配置/包解析、Schema/权限和宿主装配的剩余项，再确认Phase3A-1退出/进入条件。四类角色只能复用原Profile/ModelRegistry/Role Routing/Context/SecurityGate/Permit/Budget/Evidence/EventEngine/HealthMonitor，不另建角色或调度系统。真实DSH、实际模型与OS网络隔离留Phase4独立部署授权和证据验收。
