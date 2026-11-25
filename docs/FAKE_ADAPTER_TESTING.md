# Fake Adapter 测试与诊断 CLI

本阶段完全本地，不需要 API Key、网络或真实 Agent/LLM。`OperationAdapter` 的 submit/query/cancel、能力声明和严格响应 schema 为未来真实 Adapter 共用端口。FakeAgent 是 Application 层行为驱动器；FakeOperationAdapter 是 Infrastructure 实现，不反向污染 Domain。

Fake Provider 使用独立 provider.db，副作用提交不参与 Core 回滚。支持正常/失败、发送前失败、交接指纹不匹配、接收后响应丢失、运行中未知、费用未知、独立 Usage 补报、幂等去重、无查询能力、取消隔离；onAccepted 可在独立进程中直接退出。自报完成、重复报告、文件损坏、旧计划回执和并发预算由 FakeAgent/故障夹具组合模拟。

Fake 自报、Provider 模拟回执、运行时成果与模拟检查经过同一 Domain/Application/Repository 路径。正常业务结果不通过直接 SQL 伪造。SQL 只用于验证拒绝恶意改写、注入数据库故障或构造旧迁移基线。

## 重现

```powershell
npm run build
npm run typecheck
npm test
node --test dist/tests/integration/thirty-files.test.js
node --test dist/tests/integration/execution-recovery.test.js
node --test dist/tests/integration/execution-budget.test.js
```

30 文件夹具创建 30 个真实输入文件并计算 hash；批准契约记录 30 files / 160 segments / 759 fragments。Fake 模拟业务覆盖统计，未真实运行 759 次 LLM 推理，也不宣称已解析真实客户文件。

| 场景 | 断言 |
| --- | --- |
| A | v2 handoff 指纹不匹配，真实成功 MODEL_INVOCATION=0；自报保留，门槛拒绝，Incident 指出缺操作/成果 |
| B | 隔离 v2 后批准激活 v3；晚到 v2 证据保留，v3 Task/Attempt 不变，版本冲突诊断可查 |
| C | Core 子进程在独立 Provider 已接收后退出；Recovery UNKNOWN；非幂等重发被拒；可查询则结算，否则人工核对且保留预留 |
| D | v3 正常执行，30 模型操作、30 成果、输入输出/hash/coverage 校验、30 笔结算，Task COMPLETED |
| E | 本地契约 30 次 FILE_PROCESSING、0 MODEL_INVOCATION、30 真实落盘 JSON 成果，可接受 |

另有真正的发送前退出、响应成功后/结算前退出、双进程并发预留、重复提交、数据库回滚、证据过期/撤销/篡改/删除/目录绕过测试。

## CLI

形式：`npm start -- <command> <database-path> [arguments]`。沿用 1B 所有命令；`attempts delivery|timer <id>` 仍为事件投递尝试。

| command | 可选/必要参数 |
| --- | --- |
| task-attempts | `[taskId]` |
| operations | `[attemptId]` |
| unknown-operations | 无，包含 RECONCILING/MANUAL_REVIEW |
| evidence | `[attemptId]` |
| evidence-verify | `evidenceId`，重新读文件并验证 |
| budgets | `[projectId]` |
| budget-balance | `accountId` |
| budget-ledger | `[projectId]` |
| unsettled-costs | 无 |
| incidents | `[attemptId]` |
| incident | `incidentId` |
| incident-export | `incidentId json|markdown [newOutputFile]`；省略路径输出 stdout |
| execution-recover | 无；只扫描/保留未知，不自动请求 Provider |

CLI Worker 接入 Operation recovery。CLI 不注册真实 Provider；Fake 由库/测试显式装配，查询命令不会启动 Fake 模型或消耗费用。Library 使用自定义 Evidence root 时，CLI 校验应使用默认 `<db>.evidence` 布局；目前没有 CLI 自定义根参数。
