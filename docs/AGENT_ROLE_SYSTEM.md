# Agent role system

Phase3A-1A creates four engineering responsibility contracts: Project Manager coordinates and requests escalation, Planner proposes plans, Builder executes the authorized current task, Reviewer proposes evidence-based review. Contracts do not call a model, start a Session, approve plans, or mark tasks complete.

AgentRegistry is extended with registerRoleContract, roleContract and roleContractVersions, using immutable role_contract_versions in the existing ExecutionStore. There is no parallel Role Registry or Provider inventory. Each append carries project, logical role ID/type, sequential role_version, previous version ID, content hash and trusted local configuration. Registration is a trusted management API and must not be exposed to Agent-generated inputs. Runtime permission uses the latest version; old versions remain auditable.

Role, model and execution backend are separate. MODEL_GATEWAY needs no dummy Agent Adapter/Profile. AGENT_ADAPTER references an existing AgentProfile and checks actual registered Adapter capability support; UNKNOWN/PARTIAL is insufficient for required capabilities. New versions can alter approved backend/model mapping while the role type and fixed action envelope remain stable. No vendor name appears in the Role Domain.

The defaultRoleContractConfig factory creates strict four-role configurations; deployment supplies project/task/path/tool/profile grants and existing route policy. The factory is not a deployment authorization and no default enables actual invocation. Full automatic role collaboration belongs to Phase3A-1B/3B.
