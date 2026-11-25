# Goal-driven architecture and delivery boundaries

These six principles are durable product requirements:

1. P1 Goal-Driven: execution traces to approved goals through Project, PlanVersion and Task.
2. P2 Event-Driven Continuous Delivery: durable business facts drive follow-up work; a heartbeat is a health signal.
3. P3 Cost-Aware Autonomous Execution: approved cost policy constrains calls; future scheduling may delay unsent work without replaying UNKNOWN effects.
4. P4 Durable Project Memory: approved source references, original Evidence, immutable plans and checkpoints survive process boundaries.
5. P5 Bounded Autonomy: roles, permissions, budget, security and explicit approval remain authoritative.
6. P6 Evidence-Based Delivery: Worker claims do not constitute acceptance.

Task Completion, Milestone Completion and Project Delivery are separate decisions. Phase03A-1B implements execution plumbing and task-gate inputs; it cannot infer the latter two decisions from the former.

Current Task specs carry requirementIds and approved execution/acceptance conditions. Plan snapshots carry requirements and milestone taskKeys; Evidence belongs to Project/Plan/Task/Attempt. Requirement IDs alone are not a complete original goal/delivery contract. source_authorization_reference is descriptive; actual authorization is the current PlanVersion approval and content hash. Phase3B-1 should formalize approved goal references and trusted milestone membership without inventing another Task lifecycle.

Phase3B-1: Delivery Contract, Goal→Milestone→Task→Evidence traceability and separate integration/milestone/project acceptance. Phase3B-2: bounded diagnosis, coordination and approved next-task execution. Phase3B-4: Night Dev and price-window policy. Phase4: real deployment, DSH/LLM/OS boundary validation and L1/L2/L3 acceptance. None is authorized as complete by this phase's Fake results.
