# Context delivery protocol

Phase 03A-1B, 2026-11-06. The existing ContextAssembler and source store remain authoritative.

Before execution and at the final transport boundary, validateCurrent checks Role version, approved active PlanVersion, current Attempt/head/generation, workspace scope, Package hash, original source hashes, sensitivity and expiry. DATA_ONLY records never acquire instruction authority because a source says it is trusted. SECRET and incomplete packages remain rejected by the existing assembler.

For Model Gateway, serialization version `agentflow-model-messages-v1` uses a system message containing the registered Role Contract, approved task outputs/checks and an explicit data policy; a user message contains the Package ID/hash and structured DATA_ONLY records. No unsupported developer channel is invented. Actual Provider Adapter code translates these messages into the selected protocol. Role configuration is a trusted local control-plane input, not Agent-generated text.

For the Fake ACP peer only, `agentflow-fake-context-v1` is negotiated via initialize agentCapabilities.experimental['agentflow/fake-context-v1']. The DeepSeekHarnessAdapter exposes that negotiated protocol only for the test peer identity. It sends a structured envelope containing protocol, role_instructions, task_constraints, data_only, context_package_id and context_hash. The independent Fake Peer validates these fields and records the received envelope in its test workspace before simulating work. This validates structure preservation in a simulator; it does not prove LLM instruction isolation or real DSH support.

Standard ACP receives no equivalent high-priority Role channel through this implementation, so role-context dispatch returns CONTEXT_PROTOCOL_UNSUPPORTED. No string concatenation is described as equal isolation. The extension does not upgrade real Adapter capability declarations, real Host deployment authorization or real remote Usage metering.

Session/Attempt preparation must occur before assembling Context that references mutable Task/Attempt records. Otherwise the final guard rejects stale sources after lifecycle changes. The guard is an Agent transport authorization callback and is never represented as a Model Gateway Permit or proof of remote process isolation.

Durable result receipts contain the Context Package ID/hash, invocation reference, backend, serialization protocol, observed time and send result. `observed_at` records the local result observation, while original Operation dispatchStartedAt/acknowledgedAt and Provider/ACP observations supply the distinct dispatch and ACK timestamps. Result receipt absence after a crash is uncertainty, not evidence that nothing was sent. No full prompt body is added to these receipts; test workspace captures are explicitly Fake fixtures.
