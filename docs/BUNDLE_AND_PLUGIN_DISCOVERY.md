# Bundle and Plugin Discovery

复用已有 Runtime Inventory 和 Plugin policy，不新增注册体系。读取 dsh.profile.bundles、dsh.bundle.patch（字符串或有序文件列表），保留 Bundle 名称、版本、manifest 路径/Hash、补丁入口和依赖。

从最终激活 entry/group 树识别原生插件，disabled:true 条目不成为激活组件。按名称为 MCP/ACP/外部命令类提供分类提示；该分类不是插件功能验证。插件保留 package/version、入口与文件 Hash、manifest Hash、锁文件来源及依赖。观察级别是 FILES_OBSERVED；Schema 和权限默认 UNKNOWN，须结合现有 policy 的受信注册声明。

Manifest 缺失、版本缺失、入口不存在/越界、包解析失败均导致 UNKNOWN；npm package-lock 的精确版本冲突产生独立 Finding 来源。pnpm 锁文件只记录来源，完整锁解析、子路径 exports 条件、链接包、官方兼容/归一化与插件权限 Schema 尚未完成，返回 PARTIAL。不能仅根据 Manifest 或包名自动标记 VERIFIED，也不自动加入允许列表。

RuntimeDriftMonitor 将配置结果映射回原 Inventory；未知语义通过原 Assessment 生成 Finding，继续使用原门禁。文件 Hash 是完整性证据，不证明权限声明真实或所有动态依赖已发现。
