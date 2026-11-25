# ADR 0008 — 独立模型出口与统一计费

Accepted，2026-11-03，Phase 2B。开发前469项基线、build/typecheck通过。

模型出口与 Agent Adapter 分离：ModelProvider 是一次推理调用端口，ModelGateway 用桥接器复用既有 OperationService / BudgetService；不能在 DSH Adapter 中复制模型网络请求或账本。

使用现有单包目录结构而非建立第二个 monorepo。仅增加005 model_calls审计表；价格来源/有效期为旧JSON记录兼容可选字段，不改001–004 SQL/checksum。准备、预留和审计插入同一原SQLite事务，网络在事务外。

Provider 没有可靠幂等/费用查询保证时，一次调用最多发送一次。请求重放必须先核对；本地取消不是远端停止。输入Token上界由调用者/凭证明确配置，仅用于预留，实际费用始终来自可信Provider Usage。

独立本地代理由凭证绑定身份，路由白名单与原Attempt守卫共同约束。原始SSE字节逐块转发并背压，解析只保留当前frame和最终Usage。默认不保存正文，只保存hash与脱敏计量Evidence。

DSH源码支持自定义endpoint，但当前原生DeepSeek适配器使用Messages；本阶段提供Chat兼容代理子集，不能宣称覆盖全部DSH内部调用。真实账号/发行版/OS出口隔离和未实现协议另行验收。
