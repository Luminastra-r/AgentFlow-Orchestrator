# ADR 0003 — 运行时和首个集成的条件性推荐

状态：Proposed，Phase 1/2 验证后更新；不是最终技术栈定案。日期：2026-11-02。

## 依据与推荐

比较见 [TECHNOLOGY_EVALUATION](../TECHNOLOGY_EVALUATION.md)。推荐 TypeScript/Node.js 为 Core 首选候选，Python 为可行备选；推荐 SQLite 为首版本地事实源。不锁定具体版本/驱动，不创建 package.json 或环境配置。

理由是任务以异步协议、类型化事件和状态约束为主；TypeScript 适于明确契约，Node 可管理 stdio 进程。Python 也能满足，不将语言当成可靠性的替代。两者都需验证 Windows 取消树、DB 打包/备份及事件循环阻塞。

Harness 优先探测 ACP v1 的标准生命周期，并验证受控模型出口/证据采集；若信息缺口影响真实调用或费用控制，比较官方 SDK，而不是将所有缺失能力都虚构为 ACP 扩展。CLI 降级必须显式限制，MCP 不代替 Agent 生命周期。

## 批准条件

- Phase 1：跨平台 spike 与故障注入证据、维护者语言/分发约束明确后锁定运行时及 DB 驱动。
- Phase 2：精确发行包与 runtime/profile 版本、实际模型、取消、resume、UNKNOWN 核对和成本出口通过 smoke/conformance 后锁定集成方式。
- 若方案不能强制预算/权限/隔离，只能标明降级手动模式，不能把 Night Dev 门槛删除。

## 未决

维护者主要语言、目标 OS 支持范围、实际 API 供应商/模型、可用测试额度、Harness 发布包的精确对应关系、OS 沙箱方案。以上不阻断 Phase 0 设计完成，但阻断对应实现阶段的最终放行。

## Phase 1A 更新

运行时/数据库部分由 [ADR 0004](0004-phase-1a-boundaries-and-sqlite.md) 落实：Windows 精确实测 Node 24.22.1、TS 5.9.3、node:sqlite。该更新遵从用户 Windows 优先和不接入 Agent 的阶段范围，跨 OS/执行取消/集成部分仍 Proposed，没有扩大批准到真实平台。
