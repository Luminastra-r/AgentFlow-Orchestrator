# Effective Runtime Configuration

EffectiveRuntimeConfiguration 包含 effective_config、configuration_sources、merge_trace、unresolved_fields、unknown_semantics、fingerprint、completeness_status、plugins、bundles、files、commit 和 scope。

ConfigurationSource 保存 ID、类型、规范路径、优先次序、原文 Hash、加载时间、schema/parser 版本。Trace 保存字段路径、脱敏值、来源 ID、覆盖来源、操作及验证状态。顶层 config 的整项替换与嵌套叶子都有记录；历史 trace 是每一步观测，不把已经被删除的旧叶子冒充最终生效字段。最终有效值以 effective_config 为准。

COMPLETE_FOR_PINNED_VERSION 只适用于 STATIC_PATCH_COMPOSITION 支持范围。PARTIAL 表示发现动态/缺失/越权来源、未实现的 include 或包语义；UNKNOWN 保留为接口状态。文件内容、包入口、来源排序及允许环境值的摘要参与指纹，时间/随机来源 ID 不影响指纹。密钥、Header 值、带认证或查询参数的 URL 不进入结果原文。

解析结果不是插件 Schema 验证或真实运行证明。不能由静态 COMPLETE 推导 RUNTIME_VERIFIED，更不能由文件完整性推导 OS 网络隔离。真实范围的 Assessment 仍受上一阶段 RUNTIME_COMPLETENESS_UNPROVEN 约束。
