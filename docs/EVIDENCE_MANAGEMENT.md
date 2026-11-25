# Evidence 管理

Evidence 元数据存 SQLite，实际内容存授权本地目录。CLI 默认目录为 `<database-path>.evidence`；库通过 `EvidenceFiles` 注入根目录/大小限制。默认单文件 8 MiB，允许配置上限 64 MiB。

元数据包括 Project/PlanVersion/Task/Attempt/可选 Operation、开放 evidenceType、source、issuer、verificationStatus、URI、SHA-256、mediaType、fileSize、创建/验证时间和可选到期时间。文件名只允许系统 UUID 加 `.blob`，调用方不能传任意源路径作为 URI。

## 类型和来源

类型支持 AGENT_SELF_REPORT、AGENT_EXECUTION_LOG、MODEL_INVOCATION_RECORD、MODEL_USAGE_RECORD、TOOL_EXECUTION_RECORD、FILE_ARTIFACT、FILE_MANIFEST、GIT_DIFF、GIT_COMMIT、TEST_REPORT、SCREENSHOT、ACCEPTANCE_REPORT 和未来 Key。

| source | 含义 |
| --- | --- |
| AGENT_SELF_REPORT | Agent 声称的内容；不能满足真实调用/成果/测试条件 |
| RUNTIME_OBSERVATION | 受信运行时采集的结果、文件或执行状态 |
| PROVIDER_CONFIRMATION | 已注册 Adapter 取得的 Provider 回执/查询/Usage |
| SYSTEM_VERIFICATION | 系统检查结果 |
| HUMAN_CONFIRMATION | 受信本地控制面录入的人工依据 |

组合根创建固定来源的 recorder，给 Adapter 传最小能力；消息本身没有 source/issuer 提权字段。EvidenceService/ExecutionStore 是内部受信库入口，不能直接暴露给恶意 Agent。没有签名认证、远程身份服务或任意代码沙箱；SHA-256 证明内容未改变，不证明供应商真的执行。

本阶段 recorder 内容为 JSON，文件成果以真实落盘 JSON 文件保存；支持这些类型的元数据/结构化内容，但尚无截图二进制导入、Git 采集或真实测试进程采集器。不得将一个类型标签报告成已实现对应平台采集。

## 完整性和目录控制

写入使用 `wx` 禁覆盖、限大小、fsync 后才提交元数据；路径必须在固定 canonical root 下。检查根目录父链及文件叶子的 symlink/junction；读取时检查普通文件、大小、文件句柄身份及读取期间的大小/mtime，再核验 hash/size。

`verify` 更新 VERIFIED/FAILED 和验证时间，revoked/expired 证据不能用于门槛。Gate 每次重新读取核验，不只信任历史 VERIFIED 标签。Evidence 内容和归属有数据库不可改写约束，删除历史被拒绝。应用检查完整归属链，跨 Attempt 的 Operation 不能作为证据归属。

崩溃可能留下无元数据的孤立文件；本阶段不自动清理。证据文件被删除或篡改会验证失败，不能通过“重新生成同 UUID”覆盖修复。

Windows 已测试父目录和叶子 junction。普通文件 symlink 的创建权限在当前环境不可用，因此未宣称实测了该创建方式；实现使用相同 lstat 拒绝分支。恶意本地管理员并发替换文件系统/数据库不在保证范围；部署需保证目录 ACL，不能将证据根放在不可信用户可改写目录。未进行 Linux/macOS 平台验收。

## 敏感信息

默认省略 prompt/rawRequest/rawResponse/messages，递归遮盖 API Key、Authorization、password、secret、credentials 字段和常见 Bearer/sk token。`allowRawModelPayload` 为显式本地配置；启用仍保留秘密字段脱敏。派发异常只保存有限诊断，不原样保存 SDK 错误体。

这不是任意自然语言秘密的 DLP；受信采集器应仅提交必要执行元数据。价格/Usage 不需保存原始 Prompt。账本和诊断只引用必要 Evidence，不复制整个项目内容。
