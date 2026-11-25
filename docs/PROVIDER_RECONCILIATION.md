# Provider reconciliation

ModelProvider has an optional request-scoped reconciliation capability with queryOperationStatus, queryUsage and cancelOperation. Concrete OpenAI/DeepSeek synchronous HTTP adapters do not advertise it: no reliable per-request lookup/cancel guarantee is assumed for their current store:false/Chat path. Account aggregate Usage is never used to settle an individual Operation.

The existing OperationService reconciliation bridge can use a Provider capability to confirm status and trusted final Usage. No capability means UNKNOWN/MANUAL_REVIEW, not a resend. ModelReconciliation.queryUsage accepts only request-level final Usage; applyUsage writes trusted MODEL_USAGE_RECORD Evidence then invokes original BudgetService.settle. Duplicate matching Usage is idempotent; differing Usage appends model_usage_conflicts, retains the original settled ledger and requires explicit adjustment.

Manual confirmation uses HUMAN_CONFIRMATION through the trusted local CLI, not an Agent assertion. `model-confirm-usage <db> <json>` requires operationId, actor, usage and key. This is an administrative local control surface, not remote authentication or a Provider Usage API. The supplied usage must identify a final complete reported count; actual amounts still derive from the locked pricing snapshot.

Commands: model-unknown / model-reservations / model-usage-conflicts / model-observations, with database as the second CLI argument. Fake request-level query and cancellation capabilities are injected only in tests; they do not upgrade real provider capability claims.
