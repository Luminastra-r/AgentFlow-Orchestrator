# Runtime completeness CLI

命令统一由 `npm run runtime-security -- <command> <database> <project-id> [input.json] [--dry-run]` 调用。

| Command | 输入与输出 |
|---|---|
| `config-resolve`, `config-explain` | `{authorized_roots,runtime_profile_id,configuration}`；调用完整原生配置与包解析器，explain返回来源、补丁轨迹和完整性状态。 |
| `package-inspect` | `{authorized_roots,specifier,anchors,mode,conditions?,lockfile?}`；返回实际入口、Hash、锁证据和未确认原因。 |
| `plugin-inspect` | `{authorized_roots,configuration}`；返回完整解析器观察到的插件、包与未知语义。 |
| `plugin-permissions` | 使用下述Host descriptor；提供configuration/resources时，由实际Composition Root生成Inventory并执行Schema及权限验证。未提供时不产生插件验证成功声明。 |
| `host-verify`, `host-preflight` | 使用Host descriptor重建真实对象图，在内存数据库执行装配验证，返回完整性及预览状态。 |
| `host-report` | 返回持久化历史报告，并明确 `live_host_verified:false`，无需输入文件。 |

Host descriptor结构为 `{authorized_roots,runtime_profile_id,profiles,routes,providers,configuration?,resources?}`。profiles/routes使用现有ModelProfile/RoleRoute数据结构；providers使用现有HttpProviderConfig。resources为 `[{component_name,schema_path,declaration_path}]`。输入不能提供组件实例、验证函数或VERIFIED状态。已配置策略来自所选数据库。Provider由真实HttpModelProvider构造，Credential Resolver为不读取环境/不返回密钥的预览实现。

Host预览始终复制只读数据库到内存，并使用内存Evidence。它不启动Proxy、Worker、Timer循环，不查询进程，不发网络请求，也不探测健康。因此即使对象图装配为VERIFIED，`readiness`仍为UNKNOWN，`would_start:false`。预览生成的Host实例及Proof仅存在于内存，退出即失效；报告不能用于批准另一进程的无人值守执行。

`unattended-preflight --dry-run` 和 `unattended-launch --dry-run` 校验Contract结构、项目身份后返回 `LIVE_HOST_REASSEMBLY_REQUIRED`，不声称已通过健康或当前Host证明。独立CLI的非dry-run unattended-preflight/launch无法继承另一进程的live authority，因此拒绝启动。实际执行必须由应用进程的composeRuntimeHost完成配置/权限证明、实时健康、Assessment，然后调用同一root的launcher；不得退回旧独立Worker装配。

所有新增检查命令均保持源数据库只读。`--dry-run` 外层仍输出 `{dry_run:true,persistent_effects:false,result}`。静态插件验证仅证明声明一致性，不证明操作系统隔离或真实DSH行为。
