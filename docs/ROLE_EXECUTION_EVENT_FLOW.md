# Role Execution Event Flow

The existing SQLite EventEngine, outbox/deliveries/inbox and command receipts carry the role execution path:

1. HandoffService persists an immutable VALIDATED contract.
2. Delivery request appends `handoff.requested`, bound to Task, Project, PlanVersion, Attempt and generation.
3. The synchronous `handoff-delivery` consumer validates the durable source and queues `handoff.ready` through Core. The original consumer transaction supplies inbox idempotency and causal linkage.
4. Delivery `pump()` reads ready work outside the consumer transaction and invokes RoleInvocationService using a stable Handoff-derived Invocation ID. Replayed ready work cannot create a second Invocation.
5. `role.invocation_requested`, existing `operation.*`, original `agent.normalized`/`agent.observation_ready`, and `role.invocation_result_received` retain their distinct meanings.
6. Existing Evidence and Execution Gate services retain results, incidents and acceptance facts. Delivery queries join those facts instead of inventing a second completion state.

`handoff.delivery_observed` records repeated delivery attempts using their delivery keys. `handoff.dispatched` is emitted only when an external Operation has a nonzero dispatch count. `handoff.reconciled` records completion of the reconciliation action, not a promise that the external outcome is known. The queried original Operation remains authoritative.

Events carry PlanVersion in the envelope, Attempt in correlation and generation/Invocation/Handoff references in payload. Context delivery records use package references and hashes; ordinary events do not duplicate sensitive prompt content. New delivery facts are durable and consumable. Persistence does not prove every future business consumer ran.

Events represent business facts and approved handoff work. Original Timers handle expiry/retry and original health monitoring handles runtime health. There is no LLM polling loop. No next-task selection, autonomous replan, Milestone acceptance, Project delivery acceptance or Night Dev scheduler is implemented by these events.
