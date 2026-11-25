# ADR 0006 — Attempt、Operation、证据与预算治理

状态：Accepted，2026-11-02，Phase 1C。实施前 build/typecheck 通过，204/204 基线通过。只新增 migration 003，不改 001/002。

TaskAttempt 与 1B 的 engine_attempts 不同：后者只记录事件/Timer 投递尝试，前者记录业务执行，不能复用混淆。Operation 属于一次 TaskAttempt，不表示 Task 完成。执行头维护当前 attempt 和单调 generation，另绑定 Run epoch/PlanVersion；旧证据/费用仍可记录，但不能提交为当前成果。

TaskSpec 新增可选 executionContract。已有批准计划保持原 JSON/hash 不变，未声明契约的历史任务继续走 1A 兼容入口；声明契约的新任务必须经数据库门槛记录才能 COMPLETED。契约缺失的新执行不得通过 1C gate。自动证据门不替代未来语义 Reviewer。

Operation 在事务中写 DISPATCHING 后，事务外调用统一执行端口；重启/到期不把可能已发送的操作当作失败。核对端口返回受校验结果和证据，核对历史只追加。UNKNOWN 非幂等操作不得盲重发；支持幂等的端口必须用同 key/同指纹，重试仍有限。

Evidence 元数据进 SQLite，大文件进授权本地根。系统生成 UUID 路径、拒绝路径/链接绕过、限大小、SHA-256 和来源校验。hash 只证明完整性；来源通过受信采集 capability 区分 Agent 自报/运行时/Provider/人工。内部受信应用入口不是对恶意代码的沙箱，不能由 Agent 自行声明 Provider 信任。

预算采用明确单位的安全整数和 BigInt 中间计算；不可变 Pricing Snapshot；多作用域全部匹配并原子预留；Ledger 只追加。UNKNOWN 保留预留且 actualCost=null。实际超出预留也记真实费用、展示超支并阻止后续调用，不用拒绝记账掩盖超支。

预算范围覆盖 PROJECT/PLAN_VERSION/TASK/ATTEMPT/ROLE/MODEL；角色和模型为正交约束，并非必须强行放在单一父链。每次预留由服务计算适用账户及祖先，调用方不能省略项目账户。

计划切换继续尊重 1A“先静止/隔离才切换”。1C 提供受信隔离证据和执行头撤权，先让旧 Task PAUSED，再调用原 activateVersion；不把真实 Agent 的取消能力描述成已实现。旧 Operation 的结算仍归属旧 Attempt。

Fake Adapter 使用未来真实 Adapter 也需实现的 submit/query/cancel 能力和结果契约；Fake Provider 的接收/查询/用量存于独立 SQLite，用于证明跨系统副作用不能被本地回滚。无真实平台/网络/LLM 调用。
