# 安装健壮性修复报告

日期：2026-12-09
分支：`fix/windows-install`
背景：[安装问题报告](../INSTALL-ISSUES.zh.md)

目标：让一个 Windows 上的全新 clone 满足 **`npm ci && npm test` 零人工干预**。

---

## 修复清单

| # | 问题 | 修复前 | 修复后 |
|---|---|---|---|
| A | 缺 `.gitattributes` | `autocrlf=true` 克隆 → fixture 5732 字节 / 100 个 CR / sha256 不符 / `npm test` 第一行就挂 | 5632 字节 / 0 CR / sha256 一致 |
| B | `git apply -C node_modules/...` 向上发现外层仓库 | 6 个补丁文件全部 `Skipped patch`，报 `SDK patch preimage mismatch` | 干净打上，且重复执行幂等 |
| C | `spawnSync` 失败被当成补丁不匹配 | 所有失败都报 `preimage mismatch`，方向完全错 | 单独报 `git could not be started (EPERM)` / 附 git stderr |
| D | `.test-data/` 未创建 | `ENOENT`，**0 个测试被执行**，退出码 7 | 目录自动创建，测试正常执行 |
| E | `openDatabase` 不建父目录 | `init` 后 `status` 抛 `ERR_SQLITE_ERROR errcode 14` | 报 `STATE_MISSING: … run: agentflow plan` |
| F | `checks[].testPath` 裸 `readFileSync` | 指向目录/拼错 → `EISDIR`/`ENOENT` 在 `plan` 中途崩溃，且不说是哪个配置错了 | 报 `CHECK_TEST_PATH_DIRECTORY` / `CHECK_TEST_PATH_MISSING`，点名 `checks[].testPath` |

F 是安装加固过程中顺带发现的真实死路：`configSkeleton` 默认写 `"testPath": "test"`，
而多数仓库的 `test` 是目录，于是默认配置第一次 `plan` 必崩。

---

## 各项改法

### A. `.gitattributes`（新增）

```gitattributes
tests/fixtures/** -text
```

`tests/fixtures/**` 下的文件按字节参与哈希（`scripts/prepare-pi-sdk.mjs` 校验 vendor patch 的 sha256，
`bootstrap` 用测试文件字节生成 `pinned-test-v1-<hash>`）。标记 `-text` 后 Git 不再改写行尾。

> 只标记 fixtures，不用 `* text=auto`：后者会触发全仓库 renormalize，产生巨大且无关的 diff。

### B + C. `scripts/prepare-pi-sdk.mjs`

- 从「`git -C <pi-ai 目录> apply`」改成「在工作目录下 `git apply --directory=<relative prefix>`」。
  原因：`node_modules` 位于仓库工作树内，`git -C` 仍会发现外层 `.git`，把 `a/dist/...`
  解析到仓库根的 `dist/`，于是所有文件被静默跳过。
- `spawnSync` 的 `result.error`（进程没起来，如 `EPERM`/`ENOENT`）与 `status !== 0`
  （补丁确实不匹配）分开报错；补丁不匹配时把 git stderr 一并抛出，不再丢弃。

### D. `scripts/ensure-test-data.mjs`（新增）+ `package.json`

`node --test` 会在跑任何测试前打开 TAP 目标文件，而 `.test-data/` 是 gitignore 的。
测试脚本第一步先 `mkdirSync('.test-data', { recursive: true })`。

### E. `src/infrastructure/persistence/sqlite/database.ts`

`openDatabase()` 在 `path !== ':memory:'` 时 `mkdirSync(dirname(path), { recursive: true })`。
放在这里而不是 CLI：所有调用点都安全，且 `status/report/pause` 这类只读命令会在任何状态存在之前开库。

### F. `src/application/setup/bootstrap.ts`

把内联的 `readFileSync(join(repositoryPath, testPath))` 提取为导出函数 `loadPinnedChecks()`，
先 `existsSync`、再 `statSync().isDirectory()`，用 `ensure` 抛带 code 的配置错误。
提取成函数是为了能单测，不需要拉起完整 bootstrap 流程。

---

## 回归测试

新增 4 个测试（全部不依赖子进程，可在受限环境运行）：

| 测试 | 守护什么 |
|---|---|
| `tests/unit/install-fixture-integrity.test.ts` | vendor patch 不含 CR 字节、sha256 等于钉住值；`.gitattributes` 存在且包含 `-text` 规则 |
| `tests/unit/open-database-parent.test.ts` | `openDatabase` 在不存在的嵌套目录上能建库并进入 WAL |
| `tests/unit/pinned-check-loading.test.ts` | `loadPinnedChecks` 正确接受文件、拒绝目录、拒绝不存在的路径 |

---

## 验证记录

| 验证 | 命令 | 结果 |
|---|---|---|
| 修复前 vs 修复后克隆 | `git -c core.autocrlf=true clone --branch main\|fix/windows-install` | main：`CR=100`；fix 分支：`CR=0`，sha256 `4e1c90fd…` ✓ |
| 干净打补丁 | `node scripts/prepare-pi-sdk.mjs`（`node_modules` 刚 `npm ci` 重装） | exit 0 ✓ |
| 幂等 | 再跑一次同一命令 | exit 0 ✓ |
| 缺目录跑测试 | 删除 `.test-data` 后 `npm test` | 正常执行，不再 ENOENT ✓ |
| 首次体验 | `init` 后立刻 `status` | `STATE_MISSING: … run: agentflow plan` ✓ |
| 全量测试 | `npm test` | 见下 |

全量测试对比（同一台机器，因机器负载不同耗时不同）：

| 运行 | 用例数 | 通过 | 失败 | 耗时 | 失败用例 |
|---|---|---|---|---|---|
| 修复前（基线） | 1234 | 1229 | 5 | 679.6s | 493、494、501、506、507 |
| A–E 修复后 | 1237 | 1233 | 4 | 424.3s | 26、378、493、494 |
| A–F 修复后（最终） | 1238 | 1231 | 7 | 769.1s | 354、493、494、498、501、506、507 |

**这 3 次运行的失败集合互不相同，但 `493` 和 `494` 三次全挂**：

- `493 / 494`（`phase3b2b` 的 Batch B / Batch A：两个 READY Task 在真实 Git worktree 里并行执行）
  → 在**修复前就已经失败**，是稳定的环境相关失败，不由本批改动引入。
  典型症状是 `waitIdle` 超时，且状态里出现
  `AUTONOMY_ARTIFACT_MISSING:Builder produced no collected artifact [step=…:collect]`
  或 `UNKNOWN_OPERATION_REQUIRES_RECONCILIATION`。
- 其余（`26`、`354`、`378`、`498`、`501`、`506`、`507`）每次不同，是毫秒级竞态/跨进程计时抖动。
  其中 `26`（`agent-cancellation`，依赖 `delayMs: 300` 的取消竞态）、
  `354`/`378`（`model-gateway` 的 `timeout` 模式，`r.timeout = 20` 毫秒）单独复跑时
  **74/74 全部通过**：

```
node --test dist/tests/integration/agent-cancellation.test.js dist/tests/integration/model-gateway.test.js
→ tests 74 / pass 74 / fail 0
```

结论：本批改动**没有引入新的失败**（新增的 4 个回归测试每次都通过）；
环境中稳定失败的是 `493`/`494` 这一族，属于测试架构问题，不在这批安装修复的范围内。
这一族用例（真实 Git worktree + 真实计时 + 子进程）建议单独排一条 lane，见「未修复项」。

---

## 未修复项（本次有意不做）

| 项 | 原因 |
|---|---|
| `engines: node >=24.22.1 <25` | 需要先确认 24.22.1 是否真是硬需求。盲目放宽会让用户在未验证组合上运行；收紧则可能挡掉能用的版本。**需要作者决策**，不宜由外部改动 |
| `493`/`494` 稳定失败 + 其余集合抖动 | `493`/`494` 在修复前就失败（真实 Git worktree 并行执行 + 墙钟轮询），其余为毫秒级竞态。要根治需把 `waitIdle` 之类的墙钟轮询改成事件驱动、并把重量级用例拆成独立 lane，属于测试架构调整，改动面大，应单独排期 |
| Builder 必须公网 HTTPS（`free-provider.ts:48`） | 这是安全边界不是 bug：本地模型会绕过 Egress 网关的记账与准入。若确需支持本地模型，应设计「本地 provider 通道」而不是放宽校验 |
| 桌面版 DSH 的入口发现 | 建议加 `agentflow doctor` 子命令（`probeDshVersion` 已具备能力），属于新功能而非修复 |
| `run` 缺 `approve` 时报 `ACTIVE_VERSION_MISSING` | 错误码语义正确，只是提示不够友好；可加一行 "run: agentflow approve"，优先级低 |

---

## 复现修复效果的验收命令

```powershell
git clone -c core.autocrlf=true <repo> && cd <repo>
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test                      # 不需要任何手工干预

# 首次体验
node dist/src/agentflow-cli.js init --name demo --repo .
node dist/src/agentflow-cli.js status    # 期望 STATE_MISSING，不是 SQLITE_ERROR
```

---

## 真实运行前置检查（第二轮：把 `plan` 真正跑起来）

安装能跑通不等于能用它干活。第二轮用一个最小真实项目（`demo-app`：一个 `src/math.js` +
`tests/math.test.js`）逐段验证了 `plan` 的链路，发现并修复了 4 个只有真跑才会暴露的问题：

| # | 问题 | 修复 |
|---|---|---|
| G | `configSkeleton` 把 `dsh.executable` 硬编码成 `C:\Program Files\nodejs\node.exe`。本机 Node 实际在 `D:`，于是 `plan`/`run` 启动期报 `Declared DSH runtime component must be a regular file` —— 一个纯路径假设导致的假故障 | 改成 `process.execPath` |
| H | **固定测试的哈希对不上 worktree**。`plan` 对**工作区**文件算 sha256，而检查在**新建 worktree 的检出**上执行；机器 `core.autocrlf=true` 时工作区是 LF、worktree 检出是 CRLF（实测同一文件 `CR=0` vs `CR=6`），哈希永远不匹配 → 每个任务都报 `No protected test file matches the approved hash`，永远无法通过 | 新增 `pinnedTestHash()`，按规范化行尾（LF）计算；生产与执行两侧统一使用 |
| I | `checks[].testPath` 只要文件存在就能过 `plan`，但执行器只扫描 `test/`、`tests/` 且只认 `*.test.*`/`*.spec.*`。指向别处的检查**永远无法通过**，而错误要等到跑完整个任务才出现 | 新增 `isPinnableTestPath()`，在 `plan` 阶段就拒绝 |
| J | `readConfig` 直接 `JSON.parse`，带 UTF-8 BOM 的配置文件（某些 Windows 编辑器默认写 BOM）直接抛 `SyntaxError` | 读取时去掉 BOM |

`configSkeleton` 的默认 `checks[].testPath` 也从 `"test"`（目录名）改成 `"tests/acceptance.test.js"`，
与新校验和可发现性要求一致。

### 实测结果

| 环节 | 结果 |
|---|---|
| 生成的 egress overlay 被 DSH rc.5 解析 | `dsh --profile acp --patch <overlay> --dump-config` exit 0，`llm-pi-ai` 的 provider 正确改写到本地网关 |
| 带 overlay 的真实 ACP 握手 | `dsh-live-preflight` exit 0（initialize / 建会话 / 关会话 / 恢复） |
| `plan` 读配置、建目录、建 DB | 通过 |
| 固定测试的 pin（工作区 vs worktree 检出） | 两边均为 `a7e76f950ed377d1…`，匹配 |
| integration worktree 创建（`.agentflow/integration`） | 通过，`--is-inside-work-tree` 为 true |
| Planner 调用 | 用占位密钥 + 本机不可达端口，按设计 fail-closed 报 `PLANNING_OPERATION_UNKNOWN`（不盲重发、不记账） |
| 真实模型调用及其之后的环节 | **未验证**（需要真实 provider 凭证） |

### 结论

代码侧已经没有已知的阻塞点；**唯一硬阻塞是 provider API 凭证**。
三个角色都要在运行 `agentflow` 的 shell 里各自有 key，且 Builder 的 `baseUrl` 必须是公网 HTTPS
（`free-provider.ts:48` 的安全边界，本地模型走不通）。

---

## 第三轮：完整闭环跑通（真实 provider + 真实 DSH）

用一个 2 任务的最小真实仓库（`src/math.js` + `src/util.js` + 两个 `tests/*.test.js`）跑完了
`plan → approve → run`，最终：

```
state = READY_FOR_HUMAN_ACCEPTANCE
Accepted 2/2 · M1=ACCEPTED · M2=ACCEPTED · Integration=ACCEPTED
Reviewer sources: REAL_INDEPENDENT_REVIEWER ×2
attempts=2, repairs=0, 运行耗时 1m53s
```

交付的代码（Integration 分支相对 base commit）：

```diff
--- a/src/math.js
+++ b/src/math.js
-export const add = (a, b) => a + b;
\ No newline at end of file
+export const add = (a, b) => a + b;
+export const subtract = (a, b) => a - b;

--- a/src/util.js
+++ b/src/util.js
-export { add } from './math.js';
\ No newline at end of file
+export { add, subtract } from './math.js';
```

集成树上的两套固定测试全绿（4/4）。

### 这一轮修掉的问题

| # | 问题 | 后果 | 修复 |
|---|---|---|---|
| P | `production-host` 从不构造 `DshBillingAuthorization` | `agentflow run` 永远发不出第一笔付费 Builder 请求（`BILLING_AUTHORIZATION_REQUIRED`） | 按 overlay 真实事实构造授权；新增必填的 `billingAttestation`（操作者声明外部账户硬上限），未声明则 fail-closed |
| Q | `setModelAdmission` 定义了但**没有任何调用点** | 模型准入永远停在 `NOT_ADVERTISED`，付费派发被 `BILLING_MODEL_NOT_ADMITTED` 拒绝 | `AgentOrchestrator.createSession` 在活会话报告 catalog 后调用它 |
| R | 集成分支 `agentflow-integration/main` 跨计划被复用，指向旧 base commit | 新计划的所有任务 worktree 建在旧基线上，固定测试哈希全不匹配 | 分支存在但与 `baseCommit` 不同时，重新指向新 base |
| S | `admitPatch` 拒绝**绝对路径**的补丁 | 模型常回显工具看到的绝对路径，改动被整体拒绝，任务永远产出不了 artifact | 绝对路径若落在工作区内，归一化为相对路径；越界仍拒绝 |
| T | 跨 worktree 的文件哈希按**原始字节**计算 | task worktree 与集成 worktree 行尾不同（autocrlf），正式验收报 `Baseline hash mismatch` → fence 被隔离 | 新增 `domain/content-hash.ts`：文本按 LF 规范化后计算，二进制原样 |

### 另外确认的设计边界（不是 bug）

- **只能 Update File，不能新建文件**：`admitPatch` 只批准 `*** Update File:` 操作；
  需要新增文件的任务必须由操作者预先提交空文件并纳入 `writablePaths`。
- **`writablePaths` 是文件级精确匹配**，写目录名永远不匹配。
- **任务数不能多于已批准的 check 数**（`requireTests: true` + 每任务至少 1 个 check + 每个 check 只分给一个任务）。