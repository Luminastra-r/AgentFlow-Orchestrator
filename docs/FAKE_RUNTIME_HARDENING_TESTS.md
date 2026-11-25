# Fake Runtime Hardening Tests

npm test 使用原业务层与独立 Fake 环境。本轮新增 96 项，包含：20 项原样固定源码纯函数 Golden；Bundle/profile/home/argv 生效值和 trace；允许环境、动态表达式、无效补丁、Manifest/入口/版本/越权/锁冲突；进程 PID/父子/孤儿/复用/generation/权限及 Windows/Linux Fake；Timer/Inbox 入队、真实自动 Worker、幂等、超时/并发、恢复/耗尽、健康 TTL 和恢复不解除评估；真实本地 Proxy /healthz 不计费；旧 DSH Adapter 的本地 Session 始终 UNKNOWN。

Contract 测试包括缺失、OBSERVE 拒绝、STRICT、有限 ENFORCE、过期/快照/策略/凭证映射、直接 Worker/Core/Session 恢复入口和 Launcher。Permit 测试包括签发/消费/重放/过期、字段不匹配、持久化请求、generation、传输变化、凭证 guard、重启 inspect、真实 HTTP 严格无人值守发送和 UNKNOWN 费用保留。Dry-run 测试用真实服务和 CLI 检查原 events/assessments 未改变，健康计划不探测。

所有模型网络都为 loopback Fake Provider；没有真实 DSH、真实模型账号或防火墙命令。Windows/Linux process Adapter 使用注入系统查询 Fake，不能当作两种真实 OS 的完整验收。初始自动 Worker 测试暴露了提交后唤醒窗口，已通过同事务 ready event 修复并回归。

新增文件 cordis-resolver.test.ts、runtime-monitoring.test.ts、runtime-authorization.test.ts。保留原637个测试名称和重复次数；原 Migration007 升级测试的总版本断言改为 migrations.length，以接受008，场景及名称不变。完整日志、baseline TAP、源blob校验和Migration字节校验位于 .test-data/phase03a01/。
