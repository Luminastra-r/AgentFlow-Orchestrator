# DSH 模型计量接入

结论：固定源码确认支持自定义 Provider/baseURL。已经实现独立 Chat Completions Metering Proxy，并通过 Fake Provider 验证；没有安装或连接真实 DSH，不能报告 DSH 内部所有调用计量 PASS。

DSH 当前内置 llm-deepseek 使用 Messages `/messages`；本阶段代理不接收此协议。可行路径是让受控的 DSH llm-pi-ai Provider 使用对应 Chat 协议、loopback baseURL、独立 Gateway Credential 和显式模型目录，再为 Agent 配置 provider/model。Chat Provider 配置语法已按固定源码和独立 SDK 验证，见 [协议说明](DSH_PROTOCOL_COMPATIBILITY.md)；完整安装配置仍需部署核对，不提供会改写用户现有配置的脚本。

每个授权 Attempt/Role 使用独立凭证；凭证映射 Project/Plan/Task/Attempt/Role、固定 Model Profile、模型白名单和 Token 预留上界。凭证只保存 SHA-256，启动时由受信控制面注入，过期/撤销拒绝。模型字段不是身份依据。

代理在 Provider 边界截取直接响应 Usage，不需要依赖 ACP usage_update。ACP 上下文占用继续保持不可信账单性质。DSH 是否保留自身 Usage 不影响代理在出口处捕获已经过代理的用量。

目前支持文本、function tools、tool results、reasoning context 的 Chat 子集。图片按 [2C 参数矩阵](DSH_PARAMETER_COMPATIBILITY.md) 显式启用；Messages、其他附件、供应商扩展及未声明参数拒绝，不静默丢字段。DSH 的 compaction、子 Agent、标题生成、重试是否全部走该凭证/endpoint 尚 UNKNOWN；必须逐路径验证并约束 Provider 侧重试。没有网络出口强制时不能宣称覆盖全部费用或准许无人值守硬预算运行。

真实环境验收留待后续单独授权：固定安装包版本、设置临时独立 profile、关闭 SDK 自动重试、验证工具往返/最终 Usage/取消/辅助调用、撤销旧 Attempt 凭证和 OS 出口隔离。当前没有改 DSH 核心、用户配置、账号或密钥。
