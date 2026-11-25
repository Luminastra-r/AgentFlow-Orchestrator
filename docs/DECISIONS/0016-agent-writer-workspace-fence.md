# ADR 0016 — One durable workspace fence for managed Agent writers and formal acceptance

Status: accepted for the controlled Fake Host scope (Phase 3B-1). Not a production security control.

## Context

Formal integration/milestone/project acceptance observes workspace bytes and runs fixed checks. A second managed Agent writer could mutate the same directory between observation and commit. The verifier alone taking a lock does not exclude a Worker; a worker-only lock does not exclude the verifier. A second lock or a process-local mutex would create two authorities and could not survive a restart.

## Decision

Managed writers and the TEST_ONLY formal verifier use the existing `workspace_fences` table in the same SQLite database (migration 010). No new migration and no second lock.

- Owner key: `agent-writer|v1|<projectId>|<taskId>|<attemptId>|<executionGeneration>|<operationId>|<sessionId>`. It is derived from persisted dispatch facts, so a restart can attribute an orphan hold without an extra table.
- Acquire: `AgentOrchestrator.dispatch` prepares the operation (database only), rechecks the current generation, then acquires before creating the dispatch row or calling the external adapter. `sendPrepared` attaches to the exact persisted owner when one exists, otherwise acquires, before sending. A rejected hold cancels the never-sent operation and raises `WORKSPACE_BUSY`.
- Release: only after an observed ACP session close (`CLOSED`) and an operation in `SUCCEEDED`/`FAILED`. Timeout, disconnect, cancellation without confirmation, lost responses and UNKNOWN operations keep the hold.
- Recovery at host binding: a hold whose operation is `PREPARED` with `dispatchCount = 0` is provably unsent and is released; a settled operation with a closed session is released; everything else, including verifier holds left by a crashed composition, is quarantined. Time alone never unlocks.
- Host gate: `composeRuntimeHost` refuses to construct the Fake acceptance service unless the Agent store proves it shares the same database, and `issue` keeps returning `FAKE_ACCEPTANCE_WRITER_FENCE_UNBOUND` when no shared writer fence is bound.

## Boundaries

This is coordination inside one SQLite database and one trusted host process. It does not exclude manual edits, other databases, external processes, network filesystems or a real OS sandbox. Real DSH writers remain BLOCKED until they can prove the same fence and quiescence. Acceptance proofs are `TEST_ONLY_FAKE_HOST` and never production authorization.
