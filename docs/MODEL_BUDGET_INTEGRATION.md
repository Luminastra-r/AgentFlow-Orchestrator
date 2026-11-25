# Model Gateway 与 Phase 1C Budget

没有新 Budget Account / Reservation / Ledger。ModelGateway 在一个原 ExecutionStore.atomic 事务内，检查 Attempt 归属/当前计划、准备原 MODEL_INVOCATION、调用原 BudgetService.reserve、写 model_calls。事务内构造绑定同一 transaction 的服务实例，避免嵌套 BEGIN。网络调用始终在提交后。

PROJECT / PLAN_VERSION / TASK / ATTEMPT / ROLE / MODEL 与祖先账户仍由原 BudgetService 自动求交；调用方不能省略项目预算。价格货币/精度匹配也沿用原守卫。预算不足整笔准备回滚，没有部分预留和已发送请求。

返回完整 Provider Usage 后：先保存归一计量 Evidence，再由 OperationService 保存执行/Usage Evidence 并调用原 settle。账本去重、实际超预留事件及差额释放均复用既有实现。model_calls 记录 role/project/plan/task/attempt/operation、profile/model、price、provider request ID、usage、fallback 与错误码；归属数据库触发器禁止改写。

已发送断线/超时/取消/缺少 Usage 保留 UNKNOWN 和全部 Reservation，actualCost=null。不查询或重发不支持幂等的请求；无核对能力进入 MANUAL_REVIEW。只有当前进程明确证明尚未发送的本地校验失败，才经原 reconcile / cancelPrepared / releaseUnsent 释放。

若进程在 Provider 响应后、结算前退出，原 recover 按过期 Operation lease 转 UNKNOWN。启动宿主必须调用 gateway.operations.recover 或接入原 EventEngine recovery hook。恢复不会加载 prompt 或重新调用 Provider。

数据库证明：原双进程 Budget 竞争测试保留；新增两个真实 Gateway 子进程共享项目 1000 单位、各需900预留，只有一笔调用到达 Fake HTTP Provider。新增发送前及收到响应后进程 exit 42/43，恢复后保持900预留且拒绝重发。用真实 SQLite 文件和子进程，不依赖内存锁。
