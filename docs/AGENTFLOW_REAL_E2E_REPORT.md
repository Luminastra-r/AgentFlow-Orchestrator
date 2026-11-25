# AgentFlow — 真实双模型 E2E 报告（LOCAL_MVP_PASS）

**STATUS：`LOCAL_MVP_PASS`**

同一个 Project、同一次 Plan 批准，由两个真实 LLM（`Qwen/Qwen3.8-27B` 规划、`Qwen/Qwen3.5-397B-A17B` 经 DSH 开发）
完成了两个独立 Task，经过真实固定测试、真实独立 Reviewer（含一次真实的 REQUEST_CHANGES → 修复 → PASS）、
Git Integration 合并、M1/M2/INTEGRATION 里程碑验收，Project 到达 `READY_FOR_HUMAN_ACCEPTANCE`，
验收新鲜度为 `CURRENT`。全程 0 次逐 Task 人工 Prompt、0 次 UNKNOWN 盲重发。

| 判定点 | 结果 |
|---|---|
| 两个不同真实 LLM 参与 | `Qwen/Qwen3.8-27B`（Planner/PM/Reviewer）+ `Qwen/Qwen3.5-397B-A17B`（Builder） |
| 一次有效 Plan 批准 | planHash `45a6c1ab…`，1 次 approve，0 次重新规划 |
| 同一 Project 完成两个 Task | `implement-journal-posting`、`implement-trial-balance-renderer`，均 COMPLETED |
| 真实 DSH 开发 | 3 次派发，3 个 DSH 会话，真实 `edit/apply_patch` |
| 真实固定测试 | 3 份 `TEST_REPORT`：2 次 pass、1 次 fail（修复后 pass） |
| 真实独立 Reviewer | 3 次调用，`REAL_INDEPENDENT_REVIEWER`：PASS / REQUEST_CHANGES / PASS |
| Git Integration | 分支合入 `5ae6b32`、`8232c48`，检查通过，integration gate ACCEPTED |
| Project READY | `READY_FOR_HUMAN_ACCEPTANCE` |
| Acceptance freshness | `CURRENT` |
| 人工逐 Task Prompt | 0 |
| 越权修改 / UNKNOWN 盲重发 | 0 / 0 |

**运行摘要（项目 `de8b79a3-68f7-4de6-b355-dac02690d543`）**

| 项 | 值 |
|---|---|
| PlanVersion | `1ac1fee3-5fa4-4376-9608-a036744b736f` |
| 基线 | `1887091`（ledger-kit，2 个功能 + 4 条固定验收测试） |
| 交付提交 | `a18ee07`（journal）、`1b3fa69`（statement）；合并 `5ae6b32`、`8232c48` |
| 真实模型请求 | 39 次全部 SUCCEEDED（Builder 31、Planner 1、PM 1、Reviewer 3） |
| 真实 Token | 输入 2,209,970 / 输出 561,642 |
| 限流事件 | 9 次 429 `limit_burst_rate`，全部在请求内退避后成功，无 Task 失败 |
| 失败/未知操作 | 0 / 0 |
| 全量测试 | **1234 / 1234 通过** |

---

## 1. 限流恢复机制

### 1.1 分级，而不是一刀切

Provider 的拒绝被分成三类，只有第一类允许重发（请求被明确拒绝、无计费、无副作用）：

| 分类 | 判据 | 处理 |
|---|---|---|
| `TRANSIENT` | 429/503 且错误体是突发/速率类（如 `limit_burst_rate`） | 在预算内重试 |
| `QUOTA` | 错误体含 `insufficient_quota` / `daily limit` / `billing` / `account limit` 等 | 不重发，明确上报 |
| `NONE` | 其它状态码 | 走原有失败/UNKNOWN 规则 |

### 1.2 重试策略

- 优先 `Retry-After`（秒或 HTTP 日期），其次错误体中的 `retry_after_ms` / `retry_after`。
- 没有明确时间时指数退避（1s、2s、4s… 上限 30s）+ ±20% 抖动，避免同步风暴。
- 受 `providerRetryBudgetMs`（本次 180s）与 `providerRetryMaxAttempts`（6）双重约束。
- 只在请求被拒绝时重发；**已发送但 UNKNOWN 的请求仍然不重发**，对账约束未改。

### 1.3 超出预算之后

- `TRANSIENT`：不把 Task 判死，写入 `AUTONOMY_PROVIDER_DEFERRED`（含 `not_before`），
  由现有 scan 循环在到期后重拾；Task、Attempt、Worktree、Evidence 全部保留。
- `QUOTA`：以 `PROVIDER_QUOTA_EXHAUSTED` 停止该 Task，等待用户处理或明确授权，不持续消耗额度。
- 没有新增队列或调度器：延迟任务由既有 `pump()` 扫描 + `deferredUntil` 完成，重启后从 Evidence 恢复。

### 1.4 本次真实效果

本次 39 次请求中有 **9 次** 被 Provider 以 `limit_burst_rate` 拒绝，全部在请求内退避后成功；
没有一次 429 变成 Task 失败或阻塞，也没有触发配额停机。这是该机制在真实 Provider 上的验证。

## 2. 规划失败的幂等恢复

修复前：`plan` 在 Provider 失败后会留下 project/pricing 行，重跑必报 `IDEMPOTENCY_CONFLICT`，只能删库。

修复后：

- 价格行按 `pricingVersion` 复用，不再用带 `effectiveAt=now()` 的新输入重写；
- Project / Plan / 预算账户沿用已有记录；
- 明确失败的 Planner 调用允许用户重试；同一次运行内 UNKNOWN 仍不自动重发；
- 已有成功计划直接复用：第二次 `plan` 返回 `planning.reused = true`，**不产生第二次 Planner 调用**；
- 不跨网络请求持有 SQLite 长事务（原有结构保持）。

受控测试 `9B-1`：同一 dataRoot 先制造一次 Planner 失败，再重试成功，全程未删除数据库。

## 3. 原 Project 复用情况

- 沿用同一个 PlanVersion 与基线，未创建新的规划批次；
- 两个 Task 的既有分支与已落盘代码被直接复用；
- 集成历史干净：`1887091 → a18ee07 → 5ae6b32 → 1b3fa69 → 8232c48`，没有拼接其它批次的 Task Acceptance；
- 修复轮次发生在同一 Attempt 体系内（statement 首次测试失败 → 修复 → 通过），未重做已通过的 journal。

## 4. 真实交付成果

| Task | 提交 | 固定测试 | Reviewer | 里程碑 |
|---|---|---|---|---|
| `implement-journal-posting` | `a18ee07` | REQ-1/2 exit 0（首次） | PASS（5 条 findings） | M1 ACCEPTED |
| `implement-trial-balance-renderer` | `1b3fa69` | 首次 exit 1 → 修复后 exit 0 | REQUEST_CHANGES（7 条）→ PASS（5 条） | M2 ACCEPTED |
| 集成 | `8232c48` | integration check exit 0 | integration gate ACCEPTED | INTEGRATION ACCEPTED |

Builder 产出示例（`src/statement.js`）：账户按 UTF-16 码元排序、追加 `TOTAL` 行、每行换行、
按 RFC 4180 对含逗号/引号/换行的账户名加引号并双写内部引号。

正式验收：`formal = READY_FOR_HUMAN_ACCEPTANCE`，`acceptance.freshness = CURRENT`，
`status` 输出 `host state READY_FOR_HUMAN_ACCEPTANCE`。

## 5. 人工干预

| 类型 | 次数 | 说明 |
|---|---|---|
| 计划批准 | 1 | `approve` 绑定 planHash |
| 逐 Task Prompt/改代码 | 0 | 未人工交付任何代码 |
| 恢复操作 | 2 | 清除上次 `stop` 控制；补建集成 worktree（该缺陷已在本轮代码修复） |
| 重新规划 | 0 | 计划复用 |

## 6. 请求与 Token 消耗

- 39 次真实请求：Builder 31、Reviewer 3、Planner 1、PM 1；0 失败、0 UNKNOWN。
- 输入 2,209,970 tokens / 输出 561,642 tokens（Provider 报回的 usage）。
- 上下文规模：Builder 平均 26,749（最大 51,248），Reviewer 平均 36,240（最大 58,872），PM 47,999。
- `cached_tokens` 缺失时，证据中保留 `cached_tokens_reported: false`，不把未知缓存当作 Provider 确认的零缓存。
- 费用来源仍为 Provider usage；价格状态 `UNVERIFIED`，预算策略 `MONITOR_ONLY`。
- 已知报表缺口：Builder 的 31 次出网调用在 `report.usageByRole` 中归为 `UNATTRIBUTED`
  （egress 操作未写 `executionRoleId`），本次按操作表归因，未改代码以免影响已冻结的验收。

## 7. 本轮修复的真实缺陷

| # | 缺陷 | 根因 | 修复 |
|---|---|---|---|
| 1 | 429 固定 1.5s 重试、无分类 | 不读 Retry-After、不区分 burst/quota | 分类器 + 退避抖动 + 预算 |
| 2 | 瞬时限流直接判死 Task | 失败路径只有 block | DEFERRED + 持久化 `not_before` + 扫描唤醒 |
| 3 | 配额耗尽与 burst 同策 | 无配额识别 | `QUOTA` 不重发、明确停止 |
| 4 | overlay 重试上限 1 与网关 6 冲突 | 同一字段两处语义 | overlay 侧 clamp 到 1 |
| 5 | `max_live_calls` 硬编码 1000 | 安全上限不可配 | 提为配置（默认 10000），schema 上限放宽 |
| 6 | 集成 worktree 在分支已存在时未创建 | `if (!hasBranch)` 才建 | 检测 worktree 是否有效，prune 后补建 |
| 7 | 正式验收固定扫 `tests/*.test.ts` | 与固定测试发现同源假设 | 复用统一的测试文件发现 |
| 8 | plan 失败后 dataRoot 不可重放 | 价格行输入含时间戳 | 按版本复用 |
| 9 | 已存在计划仍会重新规划 | CLI 无复用分支 | 直接复用并返回 `reused: true` |
| 10 | 测试已通过仍会重新开发 | 无"续审查"入口 | `pendingReview()`：已验证结果集 + 全检查通过 + 无审查 → 直接进审查 |
| 11 | 成果复用缺少可观测 | — | 状态与事件记录 `PROVIDER_DEFERRED`、`review-resume` |

未新增队列、调度器、审批或运行平台；所有改动都落在既有 EventEngine / Operation / Attempt / Session / Recovery 上。

## 8. 执行效率检查

- 上下文规模已记录（见 §6），Reviewer 只接收当前 ResultSet 及其绑定的产物/清单/测试/静默证据。
- 同一 Task 只建一个 Builder 会话；修复轮次各自新建并在结束时关闭（本次 3 个会话对应 2 Task + 1 修复）。
- 修复轮次复用已落盘源码与具体失败信息（既有 repair directive），未重读全量历史。
- MONITOR_ONLY 下 egress 的 256/1024 请求上限不生效（既有测试 `5B-E1/E5` 保持通过）；live-call 上限提为可配置安全边界。

## 9. 尚未验证项

1. `pendingReview`（重启后从审查阶段续跑）本次未被真实触发——两个 Task 都在同一 Host 生命周期内完成；
   逻辑有单元级覆盖但缺一次真实重启验证。
2. `QUOTA` 停机路径只在受控测试中验证过（真实 429 均为 burst）。
3. `deferredUntil` 跨 Host 重启的恢复同样只有代码与单元级证据。
4. ISOLATED（独立 Windows 账户）路径未在本轮启用。
5. 验收陈旧只覆盖集成仓库 HEAD 与 tracked 文件，未覆盖未跟踪文件与跨 Task 依赖传播。

## 10. 判定与冻结

```
PHASE:  REAL_E2E
STATUS: LOCAL_MVP_PASS
```

- 真实双模型、真实 DSH、真实固定测试、真实独立 Reviewer（含真实驳回与修复）、真实 Git Integration、
  真实里程碑与 Project 验收，全部在同一 Project 内完成。
- 不拼接不同批次的验收；集成历史可逐提交复核。
- 通用架构冻结，后续只做实际使用中的缺陷修复与体验改进，不再新增路线图。
