# Phase 01C 验收报告

PHASE：01C

STATUS：PASS

验收日期：2026-11-03（Asia/Shanghai）。PASS 仅覆盖本阶段独立 Core、Evidence、Budget、Fake Adapter 与诊断能力。真实 Provider 核对、真实 Token 计量、真实模型费用统计均未实现、未验收，不报告为 PASS。

## 开发前检查

沿用 Phase 0–1B 的架构、Core、Task 状态机、DAG、PlanVersion、SQLite UnitOfWork、事件日志/Inbox/Worker/Timer/Recovery。开发前 build/typecheck 通过，原 204/204 测试通过；未初始化 Git、未删除数据库、未重置旧 Migration、未引入真实平台 SDK 或新增依赖。

TaskAttempt 与 1B 投递尝试、执行契约兼容旧批准 JSON、事务外派发与本地未知费用处理等调整见 [ADR 0006](DECISIONS/0006-execution-evidence-budget.md)。完整需求尾部补齐后，预算范围、Fake 五场景、Incident 与 CLI 均按补充要求实现。

## ATTEMPT

独立持久化 TaskAttempt 与 execution_heads。绑定 Task / PlanVersion / executionGeneration / Run epoch / 角色 / adapter-session / contractHash；保留多次尝试与时间、失败原因。9 个 Attempt 状态有完整合法/非法边矩阵验证。

创建、派发、可信接收、隔离、新代际及证据门成功均经过应用事务。新 Attempt 单调推进 head generation。旧 Attempt 可保留 Evidence，不能准备/预留/派发新工作或完成新计划；真实异步迟到回执测试证明旧费用仍可结算而新 Task/Attempt 完全不变。

Agent 驱动租约过期也会被发现，即使尚无模型调用。恢复保持 UNKNOWN/BLOCKED，隔离后重新派发使用新 Attempt，保留 1A 的禁止复用身份守卫。没有伪装成真实平台的 session resume。

## OPERATION

ExternalOperation 独立于 Task/Attempt，类型可扩展；持久化 provider/model、幂等 key、指纹、外部 ID、状态/时间、重试安全、核对状态、派发次数、token/lease、价格和预算引用。

10 状态完整矩阵验证。先提交 DISPATCHING intent，再调用统一 Adapter 端口；回执经 token/lease 校验；同 key 重放不会重发。请求身份有唯一约束与不可改写约束，token 不可倒退。操作成功不等于任务完成。

## UNKNOWN_RECONCILIATION

统一 query 支持五种核对结果，追加保存依据 Evidence、时间、结果。发送前/发送后进程退出均不直接认定失败；租约过期转 UNKNOWN，保留预算。不支持查询时进入 MANUAL_REVIEW，未知事实不丢失。

非幂等 UNKNOWN 不能盲重试。支持幂等时必须显式授权、同 key/同指纹、有限次数；已确认未发送可安全重新准备或取消释放。已失败幂等请求要求新 Operation/key，防止将相同 Provider receipt 重复计费。人工结果依据必须是匹配的 HUMAN_CONFIRMATION，Agent 自报无法冒充。

已成功/失败但结算前崩溃的费用也恢复为 UNKNOWN。无最终 Usage 时保持 null/预留；Provider 模拟查询或可信人工 Usage 才可结算。真实 Provider 查询未接入。

## EXECUTION_CONTRACT

批准 TaskSpec 支持 expected/required operation types、成功次数、操作上限、证据类型、成果数量与完成条件。输入 manifest/hash、30/160/759 覆盖元数据可作为批准快照的一部分。Attempt contractHash 保证不能套用新计划条件。

零模型调用是否异常由任务契约决定。30 文件模型任务要求 30 次成功 MODEL_INVOCATION；本地任务只要求 30 次 FILE_PROCESSING，不产生全局 LLM 依赖。

## EVIDENCE

SQLite 保存元数据，本地 UUID 文件保存内容；SHA-256、fileSize、归属、到期/撤销均验证。防止路径穿越、任意 URI、链接绕过、覆盖、超大文件；缺失和篡改验证失败。

五种来源和 issuer 明确区分，Agent 消息不能提权为 Provider 确认。证据完整性与来源可信度分别检查；Gate 重新读取当前文件，不只相信旧 VERIFIED 标签。JSON 证据支持开放类型；真实截图二进制/Git/测试采集器尚未开发。

## ACCEPTANCE_GATE

区分自报、可信操作、实际落盘成果、输入输出映射、自动检查、费用结算和运行时静止证明。五种门槛结果和结构化 reasons 持久化。独立语义 Reviewer 仍未实现，要求 Reviewer 的任务返回 MANUAL_REVIEW_REQUIRED。

自动通过时同事务写 GateResult、Attempt SUCCEEDED、Task acceptance/COMPLETED、历史、事件和 receipt。数据库 trigger 阻止契约 Task 仅凭旧布尔/结构化 acceptance 信息绕过证据门。文件在验收前篡改时，其他记录齐全也被拒绝。

## BUDGET

PROJECT、PLAN_VERSION、TASK、ATTEMPT、ROLE、MODEL 与祖先账户共同约束，数据库短写事务原子预留。配置 hardLimit、总 reservationLimit、warningThresholdBps、unknownCostPolicy。项目 200 单位、两个独立进程各预留 180 的测试只有一笔成功。

金额使用明确精度的安全整数，BigInt 中间计算；账本只追加，价格快照不可变且按生效时间选择，新调用不能偷用旧价格。实际 Usage 与对应 Operation/Reservation/Provider/Model 的可信证据匹配后结算，释放未使用金额。重复结算不重复扣款。

UNKNOWN actualCost=null，保留预留并默认阻止新付费调用。运行中的部分用量不作为最终费用。实际费用高于预留时如实记账并阻止后续付费调用，即使仍未耗尽项目预算；余额不显示负可用值，超支单独展示。

## FAKE_ADAPTER

FakeAgent 使用 Application 服务；FakeOperationAdapter 使用未来 Adapter 共用 submit/query/cancel 端口。Fake Provider 接收/Usage 存独立 SQLite，不被 Core 回滚。覆盖正常、假完成、0 调用、发送前失败、响应丢失、未知、进程退出、旧版本、篡改、费用未知、并发预留、超预留、重复报告等组合。

Token、价格和 Usage 为显式模拟输入；没有真实模型调用、真实 Provider 计量或真实业务文件语义验证。

## 30_FILE_CASE

测试：`tests/integration/thirty-files.test.ts`，六个测试覆盖五个场景（C 分查询/不可查询两种）。每个夹具创建 30 个真实输入文件并记录 hash，契约绑定 30/160/759。

| 场景 | 结果 | 可核验事实 |
| --- | --- | --- |
| A：v2 handoff 错误 / 假完成 | PASS | 接收的模型调用为 0，成功模型操作计数为 0；自报保留、任务不完成、Incident 指出缺失 |
| B：v2 返回 / v3 已生效 | PASS | 旧文件保留原版本，v3 Task/Attempt 不变，版本冲突被记录 |
| C：Provider 接收后 Core 崩溃 | PASS | 子进程实际退出 41；恢复 UNKNOWN；非幂等重发被拒；可查则确认并结算，不可查则 MANUAL_REVIEW 且 180 单位预留保留、actualCost=null |
| D：v3 正常恢复执行 | PASS | 30 成功模型操作、30 真实 JSON 成果、30 输入输出映射、完整 hash/coverage、30 结算；模拟实际费用 3900 单位，held=0，Task COMPLETED |
| E：纯本地处理 | PASS | 30 FILE_PROCESSING、0 MODEL_INVOCATION、30 文件成果，门槛通过、无模型账单 |

160/759 为 Fake 业务覆盖元数据，未执行 759 次真实模型推理。模型调用门槛 30 来自测试批准契约，并非将片段数与模型调用数混为一谈。

## MIGRATIONS

新增且仅新增 Migration **003 execution-governance**：task_attempts、execution_heads、external_operations、evidence_records、budget_accounts、budget_reservations、budget_ledger_entries、pricing_snapshots、operation_reconciliations、execution_gate_results、incident_contexts。未重复建立 1A/1B 表。

001/002 checksum 保持：

```text
001 90df67b6e593d5ad175320a94182e8770f293fad0f69f445ca2e2043293adb31
002 8890d02279ac1fcf56b8acc9ef9a6aa6be78640ddb2e4fc1eef2627de5a742fe
003 340ca904545832b7366c66704216bd3a063eeb119905056576947d912802b5df
```

除隔离测试的 v2→v3 升级外，实际工作区原库也已原地升级：

| 现有数据库 | 迁移前→后 | 原表数据 |
| --- | --- | --- |
| data/agentflow.db | 1→3 | 11 张原表所有行 hash 不变 |
| data/phase-1a-smoke.db | 2→3 | 19 张原表所有行 hash 不变 |

两个数据库 integrity_check=ok，foreign_key_check 无错误；旧迁移记录不变。没有删除库或通过重建库掩盖问题。

## TESTS

最终执行：npm run build PASS；npm run typecheck PASS；npm test PASS。

**总数 429，通过 429，失败 0，跳过 0。** 原 Phase 1B 的 204 个测试名称全部仍在且通过，新增 225 项：181 项独立期望状态矩阵，44 项真实 SQLite / 文件 / 子进程综合验证。原测试仅调整迁移数量断言为随 migration 列表计算，保留原有断言和场景。

环境：Windows x64、Node.js v24.22.1、SQLite 3.53.4、TypeScript 5.9.3。未新增 npm 依赖；没有运行真实 Agent 平台。当前没有独立 lint 配置，不编造 lint 通过记录。

本地验证产物：

- `.test-data/phase01c/build.log`、`typecheck.log`、`tests.log`。
- `.test-data/phase01c/migrations.json`：原地升级前后校验。
- `.test-data/phase01c/verification.json`：机器可读汇总，含原 204 项名称保留检查与日志指纹。

产物属于本地忽略目录，测试数据库在独立系统临时目录保留供审计。复现命令与各类 CLI 见 [FAKE_ADAPTER_TESTING](FAKE_ADAPTER_TESTING.md)。

## SECURITY

验证 UUID 路径、绝对根、canonical 父链、叶子 junction、拒覆盖、文件大小、hash/size、损坏/缺失、归属、到期和撤销。默认结构化脱敏，省略模型原始 Prompt/消息；不保存真实凭据。Ledger/定价/核对/Gate/Incident 不可覆盖或删除；Evidence/Attempt/Operation 身份与历史保留受数据库约束。

边界：内部库和 recorder factory 是受信控制面，不是远程认证或恶意代码沙箱；部署需保证目录 ACL。Windows 普通文件 symlink 创建权限不可用，测试用无需该权限的父/叶 junction 覆盖链接拒绝分支；未声称完成文件 symlink 创建实测、恶意管理员并发替换防护或 Linux/macOS 验收。Hash 不能单独证明来源真实性。

## ARCHITECTURE_CHANGES

所有相对 Phase 0–1B 的变更记录于 [ADR 0006](DECISIONS/0006-execution-evidence-budget.md)：

1. 新增业务执行层，复用既有 Task/Run/Plan、事务、事件与 receipt，不改原 Task 状态语义。
2. 新增可选 executionContract，历史批准 JSON/hash 保持；新契约 Task 使用强制数据库 Gate。
3. 新增 ExecutionStore/EvidenceFiles/OperationAdapter 端口，Infrastructure 实现 SQLite/本地文件/Fake Provider，Domain 不依赖它们。
4. 新增 generation/head 与 Operation token/lease fence，旧结果/成本归档但不得成为新成果。
5. 新增整数预算、不可变价格和追加账本；UNKNOWN 不释放，显式核对/人工依据。
6. Event payload 增加 execution 分支；原 EventEngine 增加可选 recovery hook，原 Inbox/消费者/Timer 机制保留。
7. CLI 增加管理诊断命令与报告导出，保留原事件 attempts 命令；未开发 Web/MCP。

主要新增目录：src/domain/execution、src/application/execution、src/infrastructure/evidence、src/infrastructure/fake；存储增量为 sqlite/execution-store.ts 与 migration 003。同步 README、文档索引、ARCHITECTURE、ROADMAP，并新增全部八份要求的交付文档。

## UNRESOLVED

当前 Phase 1C 范围内无已知阻塞。以下能力仍未实现或未实测，不计入 PASS：真实 Provider 核对/Token/费用；真实平台进程树隔离/资源锁/session resume；真实测试/Git/截图二进制采集；语义 Reviewer 与 PM；跨平台安全验收；远程认证；在线预算配置修订；证据孤立文件清理、完整备份恢复与大规模分页。

历史无契约 Task 仍保留 1A 兼容入口，不能宣称已自动获得 1C 保证。Evidence 文件系统与 SQLite 没有跨存储原子事务，采用“文件先持久化、数据库后引用”的保守策略，崩溃可能留下孤立文件。估算预留也不能约束尚未接入的真实供应商最终超额费用。

## NEXT_PHASE

建议 Phase 2 按受控顺序实施：验证 DeepSeek Harness 真实发行版本与协议；为统一端口实现单个 Adapter；接通可信回执/取消隔离/成果采集/Usage 查询和外部定价配置；验证子 Agent/SDK 调用不能绕过预算；以另行批准的小额预算运行真实故障测试；补跨平台目录权限和备份恢复。能力缺失明确降级，未具备计量/硬限制前不开放无人值守 Night Dev。

本阶段没有接入 DeepSeek/GPT/其他真实 API，没有安装 Harness 插件，没有开发 Harness/OpenCode/Codex Adapter、四角色 Agent、真实 Agent 调度、独立 Web 或完整 MCP Server。

## 必须明确的结论

| 问题 | 结论 |
| --- | --- |
| 区分 Task / Attempt / Operation？ | 是，三类持久化对象与生命周期分离 |
| 识别请求已发送但结果未知？ | 是，durable intent、token/lease 和 UNKNOWN；真实进程退出验证 |
| 防止 UNKNOWN 被盲目重复执行？ | 是，非幂等禁止盲发；同 key/指纹的显式幂等重试有上限 |
| 通过契约判断模型调用为 0 是否异常？ | 是，模型场景拒绝，本地场景接受 |
| 验证执行证据真实性？ | 在本阶段受信采集边界内验证来源、归属及文件完整性；未宣称真实平台认证 |
| 并发可靠预留预算？ | 是，真实 SQLite 双进程竞争验证 |
| 阻止旧 PlanVersion Attempt 污染新计划？ | 是，版本/epoch/head/generation/fence 与数据库事务验证 |
| Fake Adapter 完整验证 30 文件故障案例？ | 是，A–E 全部通过，C 包含可查和不可查两种 |
| 仍完全不依赖真实 Agent 平台和真实 LLM？ | 是，真实 Provider/Token/计费能力未实现、未计入 PASS |
