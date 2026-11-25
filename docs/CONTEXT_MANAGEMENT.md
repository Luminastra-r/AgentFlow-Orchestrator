# 上下文与证据管理

## 四层信息

| 层 | 内容和事实源 | 更新与读取规则 |
| --- | --- | --- |
| A 项目长期背景 | 原始需求、业务规则、架构、技术约束、ADR、术语、数据分类 | 人工/批准决策更新，版本不可变；摘要保留 source refs |
| B 已批准计划 | PlanVersion、task specs/DAG、里程碑、标准、授权范围 | 激活事务更新；模型收到准确 version/hash，不能自行覆盖 |
| C 实时执行 | 数据库 Task/Attempt、真实进展、Incident、决策、Agent 健康、预算 | 按事件更新投影；模型读的是带 as_of 和 freshness 的快照 |
| D 原始执行证据 | Diff、命令日志、测试报告、模型请求元数据/受限输入输出、截图、产物 | 本地 Evidence Store 不可变对象及来源索引，按需检索 |

## 角色读取矩阵

| 角色 | 默认读取 | 仅按需读取 |
| --- | --- | --- |
| Planner | A 中完整约束/需求引用；B 当前图和验收；C 影响闭包 | D 诊断日志、关键 Diff/失败报告及相关源码 |
| PM | A 硬性约束摘要及原始引用；B 依赖/进展契约；C 运行及预算快照 | D 可验证指标、交接日志、失败证据；不读无关整仓库 |
| Builder | A 相关规则；B 当前 task spec、直接依赖产物、标准 | C 当前 attempt/已知问题；D 所需代码、失败日志 |
| Reviewer | A 原始需求/硬约束；B 验收标准；绑定成果快照 | D 完整相关 Diff、受信检查结果/安全报告；C 决策；Builder 自评单独标低信任 |

## Bundle 构造

1. 验证角色、模式、数据目的地和执行身份；只取该 project/run 授权的信息。
2. 固定 requirement/spec/policy/plan/snapshot 版本，获取数据库一致性快照，记录 as_of。
3. 先装硬约束、任务输入输出及验收标准；再加依赖产物和与当前问题有关的证据。
4. 在 profile token 上限内检索/裁剪；保留输出及工具预算。硬约束装不下就拆任务或报错，不能静默删去。
5. 引用原文用稳定 evidence_id/hash/范围，检索缺失或摘要冲突时回源核验。禁止 summary→summary 无限替代原始需求。
6. 出站前做路径/密钥/数据分类检查，保存脱敏后的实际 bundle manifest、源 hash 与裁剪记录。

摘要记录 summarizer/model、源版本、覆盖的 requirement_ids、遗漏与不确定项、hash、更新时间。摘要不具有改变需求的权限。需求变化使相关摘要/缓存失效；同内容缓存键还需含角色、权限、目的地及模型配置，避免跨会话泄漏。

调用记录可复现“当时依据什么决定”，不要求保存不可获取的模型内部推理。敏感调用正文按用户策略加密本地保存或仅存 hash/脱敏片段，报告相应审计限制。不得为了所谓完整证据而保存密钥。

## Evidence Store 契约

`put(blob, metadata)`、`verify(id, expected_hash)`、`resolve(id, authorized_scope)`、`list(target)`、`mark_retention(id)` 为内部端口。metadata 包含 kind、producer、trust_level、project/run/task revision/attempt、plan/epoch、时间、snapshot、命令/工具版本、输入输出摘要、classification、size、content_hash 和可用性。

大文件流程：临时文件写入→flush→计算 hash→同卷原子改名→数据库登记；只有已落盘并验证的文件才可供验收。数据库先提交会造成悬空引用，因此禁用。文件落盘但 DB 未提交只产生孤儿对象，恢复扫描可回收。多文件用 manifest 标记整体完整；磁盘满/损坏使验收阻塞，不得降级通过。

信任层次：受控检查器直接捕获 > 原生可校验日志/供应商回执 > Builder 上传报告 > 自然语言自述。hash 保证内容未变化，不证明测试确实运行。Reviewer 必须能定位检查环境和成果快照；必要时重跑高风险检查。

截图需附时间、窗口/来源、任务与 hash，只作为视觉证据；不替代测试、模型调用或文件内容核验。Diff 附基线 commit、最终 tree hash、未跟踪文件清单；不能只记录一句“git diff clean”。

## 保留、隔离与报告

默认本地保存，活动 Run 依赖的原始需求、批准、关键证据和调用账本不自动清理。大日志可按策略压缩，脱敏/删节保留说明。结束 Run 后由用户配置期限；删除需要保留墓碑及受影响引用，不能继续显示为可验证 PASS。

备份包含一致的数据库快照与被引用对象清单、hash 和格式版本；恢复先验证完整性。普通会话与 Night Dev 用独立目录/Agent home；共享 A 层必须显式授权，B/C/D 不自动混用。
