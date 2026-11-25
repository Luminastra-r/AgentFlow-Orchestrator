# Security Execution Permit

每次 ModelGateway 付费调用在预算成功预留后签发，permit 必须关联现有 Operation/Attempt/Task/Run、Assessment/Inventory、policy hash、Provider/Profile、Gateway credential ID、request fingerprint、routing version、transport fingerprint、generation、5 秒 TTL 和随机 nonce。没有绑定的交互式旧项目仍获得 INTERACTIVE_OBSERVE scope Permit；无人值守绝不使用该 scope。

HttpModelProvider 完成正文/密钥/取消检查后，在 fetch 前同步调用 beforeSend。此时再次检查凭证回调、当前计划/Attempt generation、预算、Contract/安全门禁、Provider origin 与允许规则、请求/路由/传输指纹和 generation，在 SQLite 事务中 CAS consumed_at，然后才 fetch。重复消费、过期、漂移、凭证撤销或旧 Attempt 都拒绝。表对原文不可变，消费只能从 null 变为时间一次，禁止删除。

Gateway Journal 中的持久化 request hash/profile 也与 Permit 对照。缺少 transport fence 的自定义 Provider 只在交互式兼容边界使用桥接复核；UNATTENDED 拒绝该能力。直接通过普通 OperationService 派发已标记项目的付费 Operation，也必须先有未消费 Permit。Provider Adapter 仍是受信端口，谎报支持但绕开方法的恶意宿主代码不在本控制面信任边界内。

重启后只 inspect/reconcile，不重新签发同一 Operation。发送后 Usage 不完整仍 UNKNOWN、保留预留；发送前可证明 unsent 的请求走原核对流程。已消费但未发出时崩溃也不自动重放。

数据库授权与 Socket 发送不是同一个事务。Permit 缩短复核到发送的时间，但不能消除消费之后的 OS 调度、配置/凭证改变或网络栈竞态。最后的强制出口依赖 Phase 4 OS 隔离，始终 NOT_VERIFIED。
