# Phase 00 完成报告

PHASE：00

STATUS：PASS

PASS 指架构设计交付满足本阶段范围；所有模块均未实现、所有实机能力仍按验证标签区分，不代表运行系统已验收。文档是待用户审阅的基线，未擅自替用户批准技术栈或许可证。

## DELIVERED

1. docs/README.md
2. docs/PRODUCT_BRIEF.md
3. docs/USER_JOURNEYS.md
4. docs/ARCHITECTURE.md
5. docs/DOMAIN_MODEL.md
6. docs/TASK_STATE_MACHINE.md
7. docs/EVENT_ENGINE.md
8. docs/PLAN_VERSIONING.md
9. docs/AGENT_ADAPTER_CONTRACT.md
10. docs/MODEL_GATEWAY_CONTRACT.md
11. docs/CONTEXT_MANAGEMENT.md
12. docs/INCIDENT_RECOVERY.md
13. docs/SECURITY_AND_SAFETY.md
14. docs/TECHNOLOGY_EVALUATION.md
15. docs/RESEARCH_SOURCES.md
16. docs/ROADMAP.md
17. docs/DECISIONS/0001-independent-local-core.md
18. docs/DECISIONS/0002-durable-events-and-fencing.md
19. docs/DECISIONS/0003-runtime-and-integration.md
20. docs/PHASE_00_REPORT.md

## ARCHITECTURE DECISIONS

- 独立本地模块化单体，Core 不依赖 Harness 内部；Adapter 与模型驱动独立，降低替换成本。
- Outbox/Inbox、持久化定时器、幂等消费与外部意图核对；事件即时驱动，心跳只做健康/补偿。
- 任务/尝试/成果/自动检查/里程碑分离；程序掌握验收守卫，AI 负责判断和建议。
- 不可变计划、原子激活、epoch/fencing、显式复用；阻止过期 Agent 污染当前成果。
- 四层上下文、原文保留、角色 Bundle、受信证据；控制 Token 与多轮摘要失真。
- 网关覆盖 Core 与 Agent 内部调用，多作用域原子预算预留；未知费用不当作零，有限诊断/升级。
- 推荐 TS/Node + SQLite，但以跨平台/恢复 spike 决定具体版本；ACP v1 首选探测，SDK 作为能力补足候选。
- Incident/Budget/Acceptance 是现有模块内部组件，Evidence 是独立存储端口；不增加服务数量。

## UNRESOLVED

| 问题 | 当前结论 | 验证阶段/责任 |
| --- | --- | --- |
| 运行时、DB 驱动及最低 OS 版本 | 有比较和候选，未锁版 | Phase 1 spike / 维护者 |
| Harness 实际发布版本与 wheel/runtime 对应 | 固定源码提交已核查，不等于发行安装验证 | Phase 2 / Adapter 实现者 |
| ACP/SDK 真实用量、子调用和可控出口 | 不由协议存在推断；硬预算放行前必验 | Phase 2 / Gateway 实现者 |
| UNKNOWN submit 能否按上游执行标识查询 | 不假定支持；缺失则暂停人工核对 | Phase 2 conformance |
| 跨平台进程/文件/网络强隔离 | 设计边界明确，具体机制待验证 | Phase 1/2 安全验证 |
| 实际供应商、模型、预算、数据目的地 | 配置决定，无写死型号/价格 | 首个真实 Run 前 / 用户 |
| 自动计划变更范围 | 默认重大变更人工批准，可配置事先授权 | Phase 3 / 用户 |
| 最终许可证 | 建议优先 Apache-2.0，MIT 备选，未创建 LICENSE | Phase 6 发布前 / 所有者 |
| 后续四个平台的能力 | 全部 UNKNOWN，未冒充已实现 | Phase 5 各平台研究 |

## SCOPE CHECK

初始目录为空且不是 Git 仓库；未发现适用 AGENTS.md 或已有文档。交付只新增 Markdown，未初始化 Git、未写业务代码、未搭建脚手架、未安装依赖、未实现 Adapter、未发起付费模型调用、未确定最终许可证。

已完成核查：20 份文件全部为 Markdown；UTF-8 可读性、本地链接目标、代码围栏闭合、13 个必需事件、8 个必需状态及交付清单覆盖均通过。未运行实际系统测试或 Mermaid 渲染验证。

## 架构覆盖核查

| 用户关注点 | 设计依据 |
| --- | --- |
| 六主模块与四附加能力 | ARCHITECTURE，明确内部归属和事务协调 |
| 13 类必需事件及可靠性 | EVENT_ENGINE，目录、Outbox/Inbox、消费与外部边界 |
| 八必需状态与完成分层 | TASK_STATE_MACHINE，增加 DISPATCHING/PAUSED 并说明原因 |
| 四角色与四层上下文 | PRODUCT_BRIEF、CONTEXT_MANAGEMENT |
| 动态 v1/v2/v3 和过期 Agent | PLAN_VERSIONING、DOMAIN_MODEL |
| 30/160/759、两小时零调用 | INCIDENT_RECOVERY，检测→诊断→修订→canary→复用→核验 |
| 成本、缓存、调用次数与升级 | MODEL_GATEWAY_CONTRACT，未知/预留/结算分离 |
| ACP/SDK/CLI/MCP 与能力缺口 | AGENT_ADAPTER_CONTRACT、RESEARCH_SOURCES |
| 两种模式隔离 | USER_JOURNEYS、SECURITY_AND_SAFETY |
| 开源、密钥、外传与许可 | SECURITY_AND_SAFETY、ROADMAP |
| 选型论证和 Phase 0–6 | TECHNOLOGY_EVALUATION、ROADMAP、ADR 0003 |

## NEXT PHASE

建议 Phase 1 从跨平台运行时/SQLite 小型验证开始，然后实现领域 schema、状态机/DAG、事务事件、Operation/租约/fence、启动恢复、Evidence Store 和预算账本；使用 fake Adapter 做故障注入。先证明确定性内核可恢复，再进入真实 Harness 集成。具体任务及退出标准见 ROADMAP。
