# Fake DSH / ACP 协议测试

独立 Peer：`tests/fixtures/fake-acp-peer.ts`。它作为真实 Node 子进程，通过 stdout/stdin 交换标准 ACP v1 NDJSON；不导入 AgentFlow Adapter/Core，也不调用 Fake 内部函数伪造客户端成功。所有 DSH 结果路径经过实际 DeepSeekHarnessAdapter 与 StdioJsonRpcPeer。

Fake 不是 DSH 发行版或安装验证。它依据固定官方接口实现受控协议子集；原生运行、并发语义和 OS 隔离仍需真实 conformance。没有私有 task/status/query、幂等提交、计费 Token 或伪造的 cancel ACK。

## 场景覆盖

| 场景 | 验证 |
| --- | --- |
| 正常连接/Session 创建、恢复、关闭 | initialize / new / resume / close；跨 Peer 重连和关闭后持久历史恢复 |
| Agent 预设不存在 | 所选 ACP 根本没有 preset selector，客户端明确 UNSUPPORTED，不虚构查询 |
| 模型不支持 | 只选 advertised opaque 值，不支持值拒绝并尝试关闭未发布 scope |
| 正常提交、重复提交 | 实际 prompt wire；本地相同 key 不产生第二次非幂等提交 |
| 提交超时、接受后响应丢失 | 保留 UNKNOWN，不自动重发；没有原生 query 时不制造成功 |
| 正常事件、重复、逆序、非法 payload | 原始 Evidence/receipt、顺序诊断、幂等完成 |
| 断开/恢复 | 原 Session 历史可恢复；丢失的 prompt 不伪装恢复 |
| 正常完成/错误响应 | 任务成果经 Gate；JSON-RPC 失败不会完成业务 Task |
| 取消成功、超时、晚到确认 | cancelled response / 无确认 / 显式 reconciliation |
| 取消不支持 | Fake 忽略标准通知，客户端因无法区分不支持/丢失而保持 UNKNOWN；缺 close 能力另经握手明确拒绝 |
| 取消后旧结果、代际/版本竞争 | 先独立隔离、换 workspace、新 Attempt，旧结果不覆盖 |
| 自报完成无成果/坏 hash/越权路径 | 实际授权文件采集失败，Gate 不完成 |
| Usage 不可获取 | context used/size 不转为账单；预留保持，actualCost=null |
| 安全与边界 | 参数注入、Frame 超限、API Key 脱敏、权限/文件客户端 RPC 拒绝 |
| Core host 真正退出 | 接收活动事件后 exit 61；恢复保留映射、Outbox、UNKNOWN 与 180 单位预留 |

Fake 中“取消不支持”的未知结果是协议能力限制的真实反映，不能为了覆盖一个测试名称增加非标准不支持 ACK。Frame、模型和能力版本测试也不伪造原生成功。

## 两条综合路径

正常：创建会话 → Core Attempt/AGENT_DISPATCH → 标准 prompt → 实时 raw/normalized 事件 → 原 EventEngine/Inbox → 原生响应与 close → 授权文件读取/hash/输入输出 manifest → 原 Gate → Attempt SUCCEEDED、Task COMPLETED。

故障：提交 → 请求取消 → 无确认 → CANCEL_UNKNOWN/预算保留 → 独立 Fake authority 确认旧 workspace 隔离 → 新 workspace、新 Attempt/generation → 旧结果返回保留 → Fencing/Gate 禁止污染新成果。

AgentWorker 测试自动消费事件并完成门槛，扫描周期设为 60 秒以证明不依赖该次补偿扫描。其他测试显式 drain 只用于确定性驱动原 EventEngine，不绕过 Inbox/Core。

## 重现

```powershell
npm run build
npm run typecheck
npm test
node --test dist/tests/integration/agent-adapter.test.js
node --test dist/tests/integration/agent-cancellation.test.js
node --test dist/tests/integration/agent-security.test.js
```

Session/Operation/证据使用独立临时数据库/目录并保留审计。正常结果不通过直接 SQL 修改伪造；直接 SQL 仅用于故障注入、旧库升级和验证非法改写被拒。所有外部进程均为本项目 Fake Peer 或测试 Core host，没有运行真实 DSH/LLM。
