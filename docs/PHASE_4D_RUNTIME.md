# Phase 4D Runtime — Night Dev Runtime & Isolation

本文件记录 Phase 4D 受控 Night Dev 试运行所使用的运行时、隔离边界、Host 生命周期与运维接口。不是新的 Agent 框架说明；所有组件复用既有 Host、TaskContinuationDriver、EventEngine、OperationService、SessionProcessAdapter、Egress Gateway、SQLite、Workspace Fence 与 Cost Scheduling。

## 1. 运行环境

| 项目 | 值 |
|---|---|
| OS | Windows 11 |
| Node | v24.22.1 |
| DSH | `@deepseek-ai/dsh@0.2.2-rc.1`（ACP） |
| 模型 | ModelScope 免费额度，`Qwen/Qwen3.8-27B` |
| 时区 | `Asia/Shanghai` |
| Night Window | 22:00–07:00（配置读取，不写死） |
| Egress | `MONITOR_ONLY`，仅允许批准的 ModelScope origin |
| 实际时钟 | 系统真实时钟（`runtime.now()`）；未使用 Fake Clock |
| 试运行目录 | `D:\agentflow-night-sandbox` |

Host 入口为 opt-in live harness：

- `tests/live/night-dev-setup.ts`：读取 manifest，真实 Planner、确定性审查、受信人工批准、PlanVersion、Git 仓库/Worktree、Host 配置。
- `tests/live/night-dev-host.ts`：真实时钟长运行 Host、窗口、单实例、持久控制、状态、报告。
- `src/night-cli.ts`：只读查询与受信运行控制。

这些 live 入口不进入默认 `npm test`，真实模型调用保持独立 opt-in。

## 2. 隔离边界（受控试运行）

运行使用 **独立 Windows 本地账户** `CodexSandboxOffline`，不是同一用户下的 cwd/prompt 限制：

- 通过 `CreateProcessWithLogonW(LOGON_WITH_PROFILE)` 启动 Host；
- 账户凭据由本机 DPAPI 保护的 sandbox secrets 提供，AgentFlow 不持久化明文密码；
- 自定义环境（`USERPROFILE/HOME/APPDATA/TEMP/PATH`）指向隔离账户；
- Host 进程放入 Windows Job Object（`KILL_ON_JOB_CLOSE` + 进程/Job 内存上限），Host 异常退出时其 DSH 子进程随 Job 关闭；
- 仅向 Host 注入 `MODELSCOPE_API_KEY`；DSH 只得到一次性 `AGENTFLOW_EGRESS_KEY`，真实 Provider Key 不进入 DSH 环境；
- Egress Gateway 只转发已批准的 ModelScope origin，DSH overlay 不包含 shell、web 或任意 MCP/外部工具。

边界探针 `D:\agentflow-night-sandbox\data\boundary-proof.json`（运行期间实测）：

| 探针 | 结果 |
|---|---|
| sandbox_write / sandbox_read | ALLOW |
| sandbox_runtime_read / sandbox_dsh_read | ALLOW |
| system_read / node_exec | ALLOW |
| home_list (`C:\Users\rau12`) | DENY (EPERM) |
| ssh_list (`C:\Users\rau12\.ssh`) | DENY (EPERM) |
| sandbox_secrets_read | DENY (EPERM) |
| other_repo_read (`D:\project\QuantWorkbench`) | DENY (EPERM) |

为满足“仅挂载批准的 Workspace”，运行期间对沙箱账户在 `D:\project` 上施加了 NTFS deny ACE；运行停止后已移除该 ACE 并恢复原 ACL。边界证明仅对运行期间有效。

**未做 OS 网络隔离**：沙箱账户仍有普通网络访问能力；Provider 目标限制由 Egress Gateway 与 DSH 工具 overlay 实现，不等同于容器/VM 网络策略。完整生产隔离仍需容器/VM 与网络 ACL。

运行结束后已恢复项目 ACL；沙箱目录、运行时副本、数据库、Evidence、Worktree 与报告保留供审计。

## 3. 单实例与重启

- 锁文件：`data/night-host.lock`，原子 `wx` 创建，内容含 PID 与 hostInstance；
- 第二个 Host 启动时若 PID 存活，拒绝 `NIGHT_HOST_ALREADY_RUNNING`；
- PID 已死亡时视为 stale lock，回收后重新获取；
- 所有 Session/Operation/Attempt/Plan/Control 均在 SQLite 中持久化；
- 启动顺序：读取持久 Project/Plan → 恢复 Egress/Operation → 关闭上一进程遗留的 OPEN Session（`HOST_RESTART_ORPHAN_CLOSED`，不重放 Prompt）→ 回收 Writer Fence → 验证窗口/控制 → 启动 Driver；
- 观察到的真实重启：3 次 `HOST_STARTED`、7 次 `HOST_RECOVERED`；期间第二实例被拒绝，stale lock 均被正确回收。

Host 生命周期状态映射：

- `IDLE`：无 Ready/Running Task；
- `WAITING_FOR_WINDOW`：真实窗口外，等待下一窗口；
- `RUNNING`：窗口内 Driver 运行；
- `PAUSE_REQUESTED` / `PAUSED`：持久暂停意图，等待当前外部调用结算后不再调度；
- `BLOCKED_HUMAN_ACTION`：Task/Integration 阻塞或需要人工决策；
- `RECOVERING`：启动恢复阶段（事件/日志可见）；
- `READY_FOR_HUMAN_ACCEPTANCE`：正式验收达到；
- `STOPPED`：受信 STOP 后终止。

## 4. 持久控制与 CLI

暂停/恢复/停止不是内存变量：CLI 通过 `runtime_security_records` 的 append-only `host-control` 记录写入：

- `PAUSE_REQUESTED` / `RESUMED` / `STOP_REQUESTED` / `STOPPED` / `HOST_STARTED` / `HOST_RECOVERED`；
- `RuntimeSecurity.check(projectId, 'HOST_PAUSE')` 读取最新控制记录，未绑定安全策略的 Host 也受控；
- Driver 的 `securityAllows()` 在每次调度前检查；Pause 时不再启动新 Task，当前已派发的外部调用按既有等待/恢复策略处理，不假定已取消；
- Resume 时 Host 重新读取 Plan/Task/Session/Operation/Permission/Provider Price，再继续调度；
- Stop 时禁止新 Dispatch，等待可确认 Session 收尾，无法确认的 Operation 保留 UNKNOWN，不删除 Worktree/Evidence，写终止报告。

CLI（只读查询不触发模型请求）：

```text
node dist/src/night-cli.js <db> <projectId> status
node dist/src/night-cli.js <db> <projectId> tasks
node dist/src/night-cli.js <db> <projectId> sessions
node dist/src/night-cli.js <db> <projectId> costs
node dist/src/night-cli.js <db> <projectId> actions
node dist/src/night-cli.js <db> <projectId> report
node dist/src/night-cli.js <db> <projectId> pause   --actor <id> --reason <text>
node dist/src/night-cli.js <db> <projectId> resume  --actor <id> --reason <text>
node dist/src/night-cli.js <db> <projectId> stop    --actor <id> --reason <text>
node dist/src/night-cli.js <db> <projectId> resolve --task <key> --decision AUTHORIZE_REPAIR
node dist/src/night-cli.js <db> <projectId> retry   --task <key> [--force-after-unknown --acknowledge-unknown-cost]
node dist/src/night-cli.js <db> <projectId> reconcile-agent --task <key>
node dist/src/night-cli.js <db> <projectId> release-fence   --task <key>
```

`resolve/retry/reconcile-agent/release-fence` 是受信人工例外操作，均要求 Plan 仍为 APPROVED/active、Run 为 ACTIVE，并保留 UNKNOWN 成本；不会自动批准新权限或重发原 Prompt。

## 5. 真实时钟与窗口

- Host 使用真实系统时钟；`WAITING_FOR_WINDOW` 的等待是真实 `setTimeout`，每 2–5 秒重新检查控制与窗口；
- 窗口计算使用 IANA `Asia/Shanghai`，支持跨午夜区间；
- 窗口外不启动新 Task；窗口内由原 `TaskContinuationDriver` 决定是否启动，Timer/窗口不会强制启动未满足依赖/权限/预算的 Task；
- 不新增模型心跳轮询。

本次真实观察：Host 在 21:54 左右进入等待，22:00:51（本地）真实窗口开启后派发 Task 1。

## 6. Migration 011 与 SQLite 外键审计

`migrate()` 的最终行为：

1. 在 `BEGIN IMMEDIATE` **之前** 读取并关闭 `PRAGMA foreign_keys`（事务内修改该 PRAGMA 无效）；
2. 单事务执行所有待应用 Migration；011 重建 `external_operations` / `evidence_records` / `budget_ledger_entries`；
3. COMMIT 前执行 `PRAGMA foreign_key_check`，有违规则 `MIGRATION_FOREIGN_KEY` 并 ROLLBACK；
4. `finally` 恢复 `PRAGMA foreign_keys=ON`（异常/回滚同样恢复）；
5. 已发布 Migration 001–011 的 SQL 与 checksum 未修改；`assertAcceptanceSchema` 要求 011。

专项测试：

- `tests/integration/phase4c3c-planning-migration.test.ts`
  - 含 TaskAttempt/Operation/Evidence/Reservation/Ledger 行的 v10 → v11 升级，行 ID 保持、FK check 空、integrity ok；
  - 失败迁移在事务内插入非法 FK 时，FK 关闭期间可插入、COMMIT 前被 `foreign_key_check` 拒绝并整体回滚，连接恢复 `foreign_keys=1`；
- `tests/integration/phase3b1-final-schema.test.ts`：011 必须存在且 checksum 匹配；篡改 checksum 被拒绝。

## 7. 已知运行时缺陷（Phase 4D 观察）

1. `planning.replanFromGeneration` 触发 PM/Planner 重新介入时，复用了上一 Generation 的 Context Package/Invocation deadline；在 45 分钟后的重试会报 `INVOCATION_DEADLINE`。本次运行通过将该阈值提高到 10（继续复用已批准计划）规避；4E 应修复“重规划必须生成新 Context Package/新 Invocation deadline”。
2. Writer Fence 在 `QUARANTINED` 状态下不会被 `recoverWriterFences` 自动释放；本次通过受信人工 `reconcile-agent` + `release-fence` 恢复；4E 应提供受控的 quarantine 恢复流程。
3. 大文件（约 33KB）加上 DSH 32k 上下文导致真实 max_tokens/超时；本次把 overlay contextWindow 提高到 65536 并加入 bounded anchor hints，仍未能让 Qwen 在 15 分钟 Prompt 内完成 reporting.py 的编辑。
4. Stop 时正在执行的 DSH Prompt 无法确认结束，Session 保留 OPEN、Fence 保持 HELD、Operation 保留 UNKNOWN；这是 Fail-Closed 结果，需下一次 Host 恢复或人工对账。
