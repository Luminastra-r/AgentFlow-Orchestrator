# 领域模型

## 实体与关系

| 概念 | 身份与关键字段 | 关系/不变量 |
| --- | --- | --- |
| Project | project_id、canonical_repo、background_revision、data_policy | 一个项目多个普通 session 与研发 Run；默认不跨项目共享上下文 |
| Run | run_id、mode、active_plan_version、epoch、policy_revision、deadline | 明确 Night Dev；DRAFT/WAITING_APPROVAL/ACTIVE/PAUSED/WAITING_USER/COMPLETED/FAILED/CANCELLED |
| Role | role_id、职责、工具权限、context_policy、route_alias | PM/Planner/Builder/Reviewer；是逻辑角色，不是进程 |
| ModelProfile | profile_id、provider/model opaque id、能力、价格版本、credential_ref | 配置注入，型号/价格不能写入核心判断 |
| AgentInstance | agent_id、adapter_id/version、upstream_version、capabilities、health | 可承载多个隔离 Session；Agent 与模型相互独立 |
| AgentSession | session_id、external_session_id、role、mode、workspace、home、config_digest | 同一模型的 Planner/Reviewer 不共享会话 |
| PlanVersion | plan_id、version、parent、hash、approval_id、status、graph | DRAFT/VALIDATED/APPROVED/ACTIVE/SUPERSEDED/REJECTED；不可变版本 |
| Task | task_id、run_id、plan_version、task_revision、spec_hash、status、row_version | 一项明确输入输出和标准的工作；修订生成新记录，旧任务不原地改语义 |
| Dependency | predecessor/successor、kind、required_output | `task_completed`、`artifact_validated` 或 `milestone_accepted`，图无环 |
| Attempt | attempt_id、task_revision、session_id、epoch、fencing_token、lease、progress/deadlines | 每次执行独立尝试；任务完成与 attempt 成功不同 |
| Operation | operation_id、dispatch_key、attempt_id、status、external_id | 外部副作用意图，重试前核对 UNKNOWN |
| Milestone | milestone_id/version、required_tasks、criteria_hash、snapshot_digest、status | PENDING/REVIEW/ACCEPTED/REJECTED/NEEDS_HUMAN；绑定精确成果 |
| Acceptance | acceptance_id、target_revision、snapshot_digest、check_results、review_verdict、policy | 任务或里程碑的验收；不能把自然语言当签收 |
| Event | event_id、type、schema_version、aggregate_id/sequence、correlation/causation | 事件不可变，携带版本和来源，见 EVENT_ENGINE |
| ContextBundle | bundle_id、role、source_refs、hash、token_budget、classification | 每次调用的实际输入清单，可回溯原始需求 |
| Evidence | evidence_id、content_hash、kind、producer/trust、snapshot、path、retention | 文件存在及 hash 正确不等于内容真实，需要来源与语义校验 |
| ModelCall | call_id、parent_call_id、provider_request_id、role/attempt、usage/cost/status | 网关发起与供应商计费分别记录 |
| BudgetAccount | account_id、scope、limit、settled/reserved/unknown、currency | 项目/Run/里程碑/任务嵌套，原子预留 |
| Incident | incident_id、fingerprint、impact、state、diagnosis/actions | 去重聚合同一问题；有限诊断和恢复 |
| Approval | approval_id、actor、plan_hash、policy/budget/data_scope、expiry | 不可由 Agent 生成有效批准 |
| WorkItemCheckpoint | item_key、input_hash、processor_contract_hash、output_hash、status | 文件/分段级复用；不能只凭文件名跳过 |

```mermaid
erDiagram
    PROJECT ||--o{ RUN : contains
    RUN ||--o{ PLAN_VERSION : versions
    PLAN_VERSION ||--o{ TASK : defines
    TASK ||--o{ ATTEMPT : executes
    ATTEMPT }o--|| AGENT_SESSION : uses
    ATTEMPT ||--o{ OPERATION : requests
    ATTEMPT ||--o{ EVIDENCE : produces
    ATTEMPT ||--o{ MODEL_CALL : attributes
    PLAN_VERSION ||--o{ MILESTONE : gates
    MILESTONE ||--o{ ACCEPTANCE : evaluates
    RUN ||--o{ INCIDENT : records
```

## 身份、指纹与时间

使用不可猜测的稳定 ID；所有操作必须验证所属 project/run，不能仅凭 ID 读写。数据库时间使用 UTC，展示使用用户时区。超时调度保存绝对到期时间；进程内用单调时钟度量，重启后从持久化时间核对，时钟大幅偏移进入保守诊断。

任务指纹为版本化规范序列化后的 hash，至少包含需求引用、输入内容摘要、工具/处理器契约、配置摘要、输出 schema 和验收标准。另有 dispatch identity 绑定 plan version/task revision/attempt/epoch/fence，避免把内容相同的旧执行当作当前执行。

复用指纹与派发身份不同：计划升级不一定使全部文件成果失效；只有显式证明处理契约和输入兼容，才能生成 reuse record 指向旧证据。不能仅因 plan_version 不同就重做全部，也不能忽略版本继续旧任务。

## 数据约束

1. `(task_id, task_revision)` 唯一；至多一个持有有效写租约的活动 attempt。Task CAS 必须带 row_version。
2. `(consumer_id, event_id)`、`(producer_id, source_event_id)`、dispatch_key 唯一，避免重复投递产生新执行。
3. active_plan_version 只有一个；所有 READY/派发查询只接受当前授权版本及 epoch。
4. DAG 节点/边必须属于同一批准图，禁止悬空、跨 run 边和隐式里程碑循环。
5. `COMPLETED` 必须存在匹配当前 revision/成果快照的 Acceptance；依赖不以 Agent idle 或 `turn/end` 为满足条件。
6. Milestone ACCEPTED 只认可绑定 snapshot；后续成果修改使新版本重新验收，历史记录不改写。
7. 金额用十进制定点或最小货币单位，不用浮点累计；同一调用的父子账目不能重复计费。
8. 事件、证据和决策只追加；删除按保留策略做墓碑与授权审计，不让保留策略静默破坏未结束 Run。

## Phase 1A 的 Plan 身份补充

Plan 为一个 Run 的版本流，Plan.runId 唯一，Plan.activeVersionId 是活动版本事实源，Run 通过该 Plan 查询活动版本。PlanVersion 内容 APPROVED 后冻结，ACTIVE/SUPERSEDED 从指针派生。最小 Run、command_receipts 和 task_acceptances 表的必要性见 [ADR 0004](DECISIONS/0004-phase-1a-boundaries-and-sqlite.md)；未实施完整执行 Run、Attempt 或 Agent 模型。
