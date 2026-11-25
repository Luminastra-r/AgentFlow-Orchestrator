# Phase 4E — Large-File Editing, Execution Recovery & Project Acceptance Closure

PHASE：4E

STATUS：**PASS — Large-File Delivery Recovery & Formal Project Closure**

本阶段在 Phase 4D 的同一 Project、同一 Approved PlanVersion、同一验收要求下，完成了原 M2 的真实交付，并把 M1、M2、Integration 与 Project 推进到正式技术验收门。没有降低测试标准、修改用户需求或删除 M2。

---

## A. Phase 4D 历史状态取证与安全收敛

Batch 0 先以只读方式读取 `night.db`、Git worktree、DSH Session、Operations、Reservations、Fences 与 Human Actions，确认：

- Project `9628aa44…`，PlanVersion `8d161cc5…`，M1 已 COMPLETED 且 Acceptance 存在。
- M1 Integration head `76ec219`，M1 task commit `2a7055d`；M2 worktree 位于 `76ec219` 且 clean。
- 1 个 OPEN Session（external `1b740cd6…`），无存活 DSH 进程（pid 16844 已不存在）。
- 1 个 HELD Writer Fence（attempt 8 / generation 8）。
- 2 个 UNKNOWN Operation：`8c7d92b5`（MODEL_INVOCATION, gen4）、`efe01b69`（AGENT_DISPATCH, gen8）。
- 2 个未结 Reservation：`0b70aa4b` UNKNOWN、`74d2fa5b` HELD；另有 2 个 PREPARED 但从未发送的 AGENT_DISPATCH。
- 7 个 OPEN Human Action。

收敛动作全部通过受信 Host/CLI，不直接改 SQLite：

1. `pause` 持久化暂停意图；Host 重启后关闭 orphan Session（`HOST_RESTART_ORPHAN_CLOSED`，不重放任何 Prompt），恢复过期 Operation 为 UNKNOWN，并把 Writer Fence 置为 QUARANTINED。
2. `cancel-prepared` 取消 `b17a693c`、`92343ccf` 两个 dispatchCount=0 的 PREPARED Agent Dispatch。
3. `reconcile-agent` 以人工 Evidence 将 `efe01b69` 从 UNKNOWN 收敛为 FAILED；Session 已 CLOSED，Worktree clean。
4. `release-fence` 释放 QUARANTINED Writer Fence。
5. `retry --force-after-unknown --acknowledge-unknown-cost` 启动新的合法 Attempt。
6. 9 个历史 Human Action 以 `ACKNOWLEDGED` 结清，原因是相关 Operation 已核对/取消或成本 UNKNOWN 被保留，不再重发。

`8c7d92b5` 与 `9529022c` 的 MODEL_INVOCATION 成本保持 UNKNOWN，Reservation 保持 UNKNOWN，没有因价格快照为 0 就写成确定的 0 Usage，也没有盲重发。

---

## B. DSH 原生 Patch 的实际支持情况

本机真实运行 `@deepseek-ai/dsh@0.2.2-rc.1`，已安装 `@deepseek-ai/dsh-tool-fs@0.2.2-rc.1`。Base profile 的 `tool-fs` 行默认 `applyPatch: false`。

4E overlay 通过受信配置启用原生工具：

```yaml
- id: tool-fs
  config:
    applyPatch: true
    write: false
- id: fs-observation-policy
  disabled: false
```

同时保留 Base 的 web/subagent/workflow/shell/skill 等危险工具禁用。`--dump-config` 已核对组合后的配置确实包含 `applyPatch: true`、`write: false` 与 `fs-observation-policy` 启用。

工具集合为 `glob`、`read`、`edit`、`apply_patch`；`write` 被关闭，避免模型再次整文件覆盖 `reporting.py`。`grep` 未单独加入授权列表，`glob/read` 已足够定位；底层搜索仍运行在 `CodexSandboxOffline` 用户边界内。

真实运行证据：gen10 与 gen11 各产生一次 `apply_patch` 权限请求，均为：

```text
apply_patch  WRITE_FILE  allow_once
Approved update-only patch for 1 operation(s) inside approved output files
```

---

## C. 工具权限与 Patch 安全

新增 [patch-admission.ts](file:///d:/project/AgentFlow%20Orchestrator/src/domain/agents/patch-admission.ts)，在 DSH 工具产生任何副作用前对整份 Patch 做准入：

- 只解析 Codex 风格 `*** Begin Patch` / `Update File` / `Add/Delete/Move File` / hunk。
- 只允许 `Update File`；Add、Delete、Move 一律拒绝。
- 所有路径必须为 workspace-relative，且位于 `allowed_write_paths`（本 Task 的 approved outputs）。
- 拒绝绝对路径、`..` 逃逸、缺失目标、符号链接目标、非普通文件、超大文件。
- 对每个 hunk 的旧行块做精确与尾空白容错匹配；同一块出现多个候选位置时以 `PATCH_AMBIGUOUS_HUNK` 拒绝，要求模型补充上下文。
- Patch 语法失败、空 Patch、缺少 `input` 字段均在调用前拒绝。

`decideDshPermission` 只对完整通过准入的 Patch 返回 `allow_once`，并以受信解析器核对全部受影响路径与操作类型。`fs-observation-policy` 额外要求先读后写并拒绝过期版本。

DSH 的 Patch 提交语义按官方实现处理：预检失败无副作用；提交期间部分失败保留已发生变更；提交结果 UNKNOWN 不重放。Collector 与 Task Gate 仍以实际 Worktree 文件和固定测试为准。

定向测试：`tests/unit/patch-admission.test.ts` 覆盖唯一 hunk、歧义 hunk、Add/Delete/Move、越界/绝对/测试文件路径、缺失目标、语法错误与授权路径校验；`tests/unit/free-provider.test.ts` 覆盖 overlay 的 `applyPatch`/`write`/`fs-observation-policy` 组合与篡改证明。

---

## D. 大文件读取、编辑与上下文利用

`reporting.py` 约 35 KB。4E 不再把整文件重写作为默认路径：

- Builder Prompt 与 Continuation Directive 明确要求用 `large_file_hints.anchors` 选择 `read(offset, limit)` 窗口；
- hints 提供 `metrics_snapshot` / `metrics_summary` 的行号、签名与 18 行上下文；
- 使用 `apply_patch` 的 hunk 上下文定位唯一位置；
- `write` 关闭，无法整文件覆盖。

真实结果：最终 integration diff 仅 `src/quant_core/reporting.py`，**44 insertions / 5 deletions**；新增 `_CANONICAL_METRIC_KEYS`、`_SNAPSHOT_KEYS`、`metrics_snapshot()`，并让 `extra_metrics` 只补缺不覆盖 canonical 指标。文件没有按全文重写。

---

## E. PM Replan Context / Deadline 修复

4D 的 `INVOCATION_DEADLINE` 根因不是“旧 Context Package 被复用”，而是：Context Package 生命周期为 `min(now + 5 min, source expiry)`，而 `invokeDirect('pm', …)` 直接把 deadline 设为 `now + handoffTtlMs`（15 min），首次真正触发 Replan 时必然超出 package 生命周期。

修复：

```ts
clampInvocationDeadline(now, ttlMs, packageExpiresAt)
  = min(now + ttlMs, packageExpiresAt - 1000)
```

并在调用前确认 deadline 仍大于当前时间。新增单元测试固定该边界。

M2 的交付策略是“复用原已批准 Task，只改局部实现”，因此 4E 运行配置为 `APPROVED_PLAN_REUSE` + `replanFromGeneration=10`，没有因为一次失败就重新规划整个 Project，也没有机械生成新 Task。原 PlanVersion、Task 目标与验收标准保持不变。

---

## F. 原 M1 成果保留情况

- M1 仍为 `canonical-risk-metrics`，Task Acceptance 与集成 commit 未变。
- M1 integration commit：`2a7055d`；M1 合并点：`76ec219`。
- 4E 的 M2 worktree 以 `76ec219` 为 base，M1 源码与测试保持原样。
- M1 的 Task Acceptance、M1 集成提交与 M1 Milestone 均在最终正式验收中被重新核对并 ACCEPTED。

没有丢弃 M1 后从零重做整个项目。

---

## G. 真实 M2 交付

4E 的新 Attempt 链：

| Attempt | Generation | Provider results | 结果 |
|---|---|---|---|
| 9 | 9 | 6 + 1 个无响应请求 | Prompt 900s 超时，无文件变更，AGENT_DISPATCH UNKNOWN |
| 10 | 10 | 8 | 17:11:56 真实 `apply_patch` 落盘；Prompt 900s 超时，AGENT_DISPATCH UNKNOWN；变更被保留 |
| 11 | 11 | 7 | 在 settled Worktree 上再次 `apply_patch` 并完成；Task Gate ACCEPTED |

关键安全动作：

- gen9 超时后 Session 由 Host stop/restart 关闭，UNKNOWN 保留，没有重发。
- gen10 的 Prompt 超时发生在真实 Patch 落盘之后。通过 `reconcile-agent --preserve-worktree` 记录人工核对 Evidence 与文件 SHA-256（`c08517d7…`），把 Operation 收敛为 FAILED，但**保留**未提交的真实变更；`release-fence --preserve-worktree` 仅在变更路径全部属于 approved outputs 时释放 Fence。
- gen11 以 `canResumeSettledWorktree` 路径附着同一 Worktree，允许未提交变更进入新 Attempt；模型再次用 `apply_patch` 完成实现，Collector 采集真实文件，固定测试通过。

最终 M2：

- Task `reporting-json-snapshot`：COMPLETED，Acceptance `60edf2c6…`。
- Task Gate：ACCEPTED，`reviewerVerdict: PASS`。
- Pinned test：`pinned-test-v1-b12bc386…` 退出码 0，1/1 通过，覆盖 JSON-safe snapshot、canonical 优先级、flat equity 的 `None` 语义。
- M2 task commit：`80c2e42`。
- Integration：`6b7bd5c`，tree `51e6c23`，两个 Task 均已合入。

---

## H. Task / Milestone / Project Acceptance

4E 重新核对了原 Delivery Contract、Coverage、Pinned Checks、Artifact Snapshot、Evidence Coverage 与 Git Integration，然后正式运行 Integration / Milestone / Project Acceptance。

最终持久状态：

| 项目 | 状态 |
|---|---|
| M1 Task | COMPLETED + ACCEPTED |
| M2 Task | COMPLETED + ACCEPTED |
| M1 Milestone | ACCEPTED（snapshot digest + review evidence） |
| M2 Milestone | ACCEPTED（snapshot digest + review evidence） |
| INTEGRATION Milestone | ACCEPTED（snapshot digest + review evidence） |
| Integration | ACCEPTED，head `6b7bd5c` |
| Project | **READY_FOR_HUMAN_ACCEPTANCE** |
| formalStatus | READY_FOR_HUMAN_ACCEPTANCE |

4E 还修复了一个 4D 遗留不一致：正式 Accept 只写入了 formal receipt，`milestones` 行仍为 PENDING。现在 `GitIntegrationCoordinator` 在 milestone formal accept 后，用受信 Evidence 与 Core `acceptMilestone` 把持久 milestone 置为 ACCEPTED，避免出现“READY_FOR_HUMAN_ACCEPTANCE 与 PENDING milestones 并存”。

没有伪造人工最终批准；人工最终验收仍待用户完成。

---

## I. Session、Fence、UNKNOWN 与 Human Action

最终状态：

- Sessions：11 个，OPEN **0**，全部 CLOSED。
- Workspace Fences：M1、M2、Integration 全部 **RELEASED**。
- Operations：67 SUCCEEDED、4 FAILED、3 **UNKNOWN**、2 CANCELLED、0 PREPARED、0 DISPATCHING。
- 3 个 UNKNOWN 均为 MODEL_INVOCATION（attempt 4、8、9），只保留成本不确定性；对应 3 个 Reservation 为 UNKNOWN，0 HELD，59 SETTLED。
- Human Actions：4E 新建 8 个，4E 内结清 15 个（含 Batch 0 的 9 个），最终 OPEN **0**。
- 没有把未确认停止的 Session 当成安全结束；没有释放仍有未决 Agent Dispatch 的 Fence；没有删除 Worktree 或 Evidence。
- 一个 stale `fake-acceptance` integration fence 曾阻断 formal rerun；在确认 integration worktree clean 后，用受信 `release-integration-fence` 释放，随后 formal 正常完成；最终 formal HELD fence 以 `--include-held` 释放。

---

## J. Provider 请求、Token 与效率对比

4E 真实 ModelScope Qwen 请求（仅统计 4E 时间窗内、attempt 9–11）：

| Attempt | Provider results | Input | Output | Cached |
|---|---|---|---|---|
| 9 | 6（另 1 个请求无响应） | 117,285 | 13,245 | 63,872 |
| 10 | 8 | 251,999 | 17,745 | 134,528 |
| 11 | 7 | 182,151 | 10,078 | 67,328 |
| **合计** | **21 results / 22 requests** | **551,435** | **41,068** | **265,728** |

- 实际发送 22 个请求，21 个有结果；1 个无结果，进入 UNKNOWN，未重发。
- 4D 基线 M2：8 个 Attempt、0 个 Artifact、无 M2 验收。
- 4E M2：3 个新 Attempt、1 个真实被接受的 Artifact；gen9 无源码变化，gen10 产生 1 次真实局部 Patch，gen11 完成并交付。
- 不把 4D 的 33 个 Builder 请求（含 M1 与整体运行）与 4E 的 21 个结果混为同一口径；上表是 4E 时间窗内 attempt 9–11 的专属结果。
- MONITOR_ONLY 继续生效；没有任意金额、Token 或 Turn 阈值阻止正常获授权工作。
- 价格为免费 ModelScope，Ledger settledUnits = 0 表示零边际价格，不代表真实账单；保留 `REAL_BILLING_RECONCILIATION_PENDING`，不宣称折扣收益。

---

## K. L1 / L2 / L3

### L1 定向测试

- `patch-admission`：6 项通过。
- `free-provider` overlay 的 `applyPatch`/`write`/`fs-observation-policy`：通过。
- `planning-granularity` 的 deadline clamp：通过。
- `phase3b2a-continuation`、`phase4c3c-continuation`、`planning-invocation`：通过。
- `phase4d-night-control`：通过。

### L2 真实 DSH / 真实 Qwen

- 真实 DSH `0.2.2-rc.1` + 真实 Qwen + 真实 Egress Gateway；
- gen10 与 gen11 各执行一次真实 `apply_patch`（permission evidence 均为 allow_once）；
- M2 固定 Python 测试真实运行并通过；
- 原 Task Gate、Integration、Milestone、Project Acceptance 全部真实运行；
- 真实 Host 重启、真实 Provider 超时、真实 UNKNOWN、真实人工暂停/恢复/停止均发生并被处理。

### L3 全量回归

- `npm run typecheck`：通过。
- `npm run build`：通过。
- `npm test`：最终 **1152/1152 PASS**，0 fail / 0 cancelled / 0 skipped，约 241.8 s，并发度 4。
- 说明：在最终 clean run 之前，两次全量运行各出现过 1 个不同的时序敏感集成测试失败：
  - `phase3b2a-continuation` 的 `waitIdle` 在并发负载下超时；
  - `model-gateway` 的 `openai: missing retains unknown liability` 出现一次 `0 !== 1`。
  两者在单独运行时分别 3/3、2/2 通过，且在两次失败之间没有代码变更；最终全量 run 干净通过。这是测试时序稳定性观察，不是 4E 功能回归，列入 4F 改进项。

### Migration / Hash

4E 未新增或修改 Migration。Migration 001–011 的 checksum/FK 顺序保护仍在全量测试中执行并通过。011 的 `foreign_keys=OFF` 必须在 `BEGIN` 之前、COMMIT 前 `foreign_key_check`、finally 恢复的审计结论继续有效。

---

## L. 未完成的生产能力

4E 是**受控试运行**，不是生产发布。仍保留：

- `REAL_BILLING_RECONCILIATION_PENDING`
- `PRODUCTION_OS_SECURITY_NOT_VERIFIED`
- `HUMAN_IDENTITY_AUTH_NOT_VERIFIED`
- `REAL_DISCOUNT_SAVINGS_NOT_VERIFIED`

隔离仍是 Windows 独立本地用户 + Job Object + DPAPI + Egress 凭证隔离，不是生产容器/VM 沙箱；CLI 操作者是受信宿主/运维，不是已认证的生产身份。

---

## M. 20 条 PASS 标准核对

| # | 标准 | 结果 |
|---|---|---|
| 1 | 4D 遗留执行状态完成可信取证 | PASS |
| 2 | 不盲目释放 UNKNOWN 关联的 Writer Fence | PASS（有 evidence 的 reconcile + release） |
| 3 | 未确认副作用的 Prompt 不自动重放 | PASS（3 个 UNKNOWN 保留） |
| 4 | DSH 具备可用的受控局部 Patch 能力 | PASS（apply_patch, allow_once） |
| 5 | Patch 副作用前完成路径与操作类型验证 | PASS（patch-admission） |
| 6 | Patch 部分失败与 UNKNOWN 正确留证 | PASS（DSH 语义 + UNKNOWN/Evidence） |
| 7 | 大文件使用必要窗口，不依赖整文件重写 | PASS（anchors + 44/5 diff） |
| 8 | PM Replan 不复用过期 Context/Deadline | PASS（clamp + 单测） |
| 9 | Task 不因文件数量机械拆分 | PASS（原 2 Task 计划不变） |
| 10 | 已验收 M1 成果保留 | PASS（76ec219/2a7055d） |
| 11 | 真实 Qwen 完成 M2 源码修改 | PASS（真实 apply_patch） |
| 12 | M2 受保护测试通过 | PASS |
| 13 | M2 原 Task Gate ACCEPTED | PASS |
| 14 | M1/M2/Integration 正式 Milestone 验收通过 | PASS（三行 ACCEPTED） |
| 15 | Project 达到 READY_FOR_HUMAN_ACCEPTANCE | PASS |
| 16 | Session/Fence/Operation 状态符合事实 | PASS（0 OPEN / 全 RELEASED / 3 UNKNOWN） |
| 17 | 无未授权文件修改 | PASS（仅 reporting.py） |
| 18 | Usage/Ledger 可信，UNKNOWN 不归零 | PASS（3 UNKNOWN reservations） |
| 19 | 全量回归通过 | PASS（1152/1152） |
| 20 | 不升级受控环境的生产信任标签 | PASS |

---

## N. 下一阶段建议（4F）

1. 为 Egress Gateway 的 upstream `fetch` 增加有界超时/AbortController；当前 900s Prompt 超时后才关闭连接，gen9/gen10 各浪费约 15 分钟。
2. 把 `runFormal` 的 integration fence 释放放入 `finally`，避免正常退出后仍留 HELD fence，需要人工 `release-integration-fence --include-held`。
3. 继续保留 `write` 关闭 + `apply_patch` 局部编辑；为每次 Patch 记录 operation 数、hunk 数、读取窗口字节数与读取次数，形成可比较的“单位交付价值”指标。
4. 处理并发下 `phase3b2a` / `model-gateway` 的时序敏感测试，避免最终回归偶发失败。
5. 生产化前补齐容器/VM 隔离、网络 allowlist、身份认证与 Provider 账单对账。
6. 不为提高成功率而放宽 Patch 准入；下一次真实运行继续使用 update-only + approved outputs。

---

## 最终回答

**AgentFlow 是否已经能够针对真实复杂代码文件，使用安全、局部、可验证的修改方式完成实际开发任务，并在遭遇执行中断后保留原有成果、恢复工作，直到取得正式 Project 技术验收？**

**是（受控试运行范围内）。** 真实 Qwen 通过真实 DSH 的 `apply_patch` 在约 35 KB 的 `reporting.py` 上产生了 44 行新增 / 5 行删除的局部修改；该修改在 900s Prompt 超时后仍被保留，并通过新的合法 Attempt 在同一 settled Worktree 上完成交付；固定测试通过，Task Gate ACCEPTED，M1/M2/Integration 三个 Milestone 正式 ACCEPTED，Project 达到 `READY_FOR_HUMAN_ACCEPTANCE`。UNKNOWN 未重发，成本未归零，Fence 与 Session 已按真实状态收敛。

该结论不自动升级为生产无人值守信任；生产 OS 隔离、身份认证、真实账单对账与长期可靠性仍需后续阶段验证。
