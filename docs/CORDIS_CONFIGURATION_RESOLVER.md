# Cordis Configuration Resolver

固定依据为 ce7073d51254c26cd63b22a60835b8f948deb447，不安装 DSH。实现位于 src/application/runtime-discovery/cordis-resolver.ts，沿用当前单包架构。

直接核对 vendor/include/src/index.ts 的 applyEntryPatches 和 app-boot/profile.ts、index.ts、launch-environment。纯函数的原样副本及 MIT 许可位于 tests/fixtures/vendor/，20 个 Golden 场景将兼容实现与上游纯函数逐项比较。没有加载整个 Harness 或执行插件。

语义：先克隆已有 entry list；ID map 索引 group.config 子项，重复 ID 最后一个匹配；insert 向根或已有 group 追加，新增条目立即可被后续补丁定位；非 group 插入、缺失目标、缺失 ID、name 不匹配产生诊断。其他字段按项覆盖，config 是整体替换，不深合并。null 原样赋值，空对象/数组整体替换。删除旧字段通过替换完整 config 实现；没有独立的数组删除或字段删除操作符。disabled 不删除条目。Golden 包含替换 group 后旧索引的上游行为。

按 profile manifest 中 bundles 顺序加载 Bundle，再加载 profile、home、argv overlays；home 高于 profile。Bundle 包按安装 anchor、profile anchor 顺序查找；插件采用受控静态包路径查找。相对插入入口转换为相对于补丁文件的 file URL。嵌套 include、复杂 exports/运行时注入、官方 Profile 迁移/归一化、平台兼容和 telemetry 推导尚未完整复现，必须人工复核；不能把静态结果解释成完整运行树。

解析 JSON/YAML，实际源码未显示 TOML 原生支持，因此不新增 TOML 依赖。YAML 使用受限 core 数据解析及 !!js 精确白名单；与上游 js-yaml JSON_SCHEMA 的所有边界标量/标签语义尚未做穷尽对照。这是阶段 PARTIAL 的原因之一。未知动态表达式不执行，标记 UNKNOWN。只可静态还原宿主授权的 process.env.NAME；Secret 引用保留脱敏值。

读取能力由 AuthorizedRuntimeFiles 的明确根目录授予。拒绝越界、目录链接、非规范路径；每文件 1 MiB、累计 16 MiB、最多 1024 文件。源 Hash 与发现时间保留。Node parseEnv 解析显式 .env；inherited > project-env > user-env，Windows 名称折叠。复用固定源码 bootstrap-only 名称及 Home Proxy 特例；不展开整个 process.env，不执行动态脚本。
