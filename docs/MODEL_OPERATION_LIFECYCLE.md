# Durable model operation lifecycle

Existing state machine retained: PREPARED → DISPATCHING → ACKNOWLEDGED → RUNNING → SUCCEEDED/FAILED/UNKNOWN. Adapter submission still occurs outside database transactions.

HttpModelProvider observes valid 2xx headers as ACKNOWLEDGED, the first parsed generation datum as RUNNING, and native Usage arrival as USAGE. Non-streaming firstTokenAt is only the time the completed body becomes inspectable, not a claimed first-token network timestamp. Provider errors/transport loss become UNKNOWN when a final result or charge cannot be established.

OperationService.observe validates the original dispatch token and unexpired lease. It records append-only model_observations with provider request ID and observation timestamp. Operation adds compatible optional firstTokenAt, usageReceivedAt and lastObservedAt; existing acknowledgedAt/completedAt remain. Header x-request-id is captured independently of final completion IDs. Missing IDs stay null. Stream flags ensure only lifecycle nodes are persisted, not a transaction for every token. Stream Usage Evidence is saved before final settlement; process failure can still leave UNKNOWN reserved cost.

Dispatch finalization accepts the same active DISPATCHING/ACKNOWLEDGED/RUNNING token and does not repeat already-applied state transitions. Failure/recovery cannot promote old dispatch tokens. Original Attempt/epoch/generation guards remain for new work; late old charges remain attributable to the old Attempt.

006 recreates only the Operation identity trigger to permit new observation timestamp fields; all request identity fields remain immutable. Migrations001–005 are untouched. Crash tests exit44 after ACK, RUNNING and Usage; existing before-send/after-response process tests remain. Recovery holds the reservation and refuses replay. Network disconnection alone never proves Provider cancellation or zero cost.

HTTP `x-request-id` takes precedence over completion/body IDs throughout streaming observations, normalized response, Operation and model_calls. Body IDs are a fallback when the header is absent; raw SSE retains its original completion ID. This keeps request-scoped reconciliation correlated to the same ID observed at ACK. Both Chat and Responses have regression coverage.

Acknowledged request IDs also survive stream/transport failure in both external_operations and model_calls, so later UNKNOWN reconciliation retains the observed provider identity instead of replacing it with null.
