# Phase 3B-1 acceptance closure: writer fence bound

Status: closed for the controlled Fake Host scope. Real DSH, real Agent execution, production identity and Night Dev remain BLOCKED / NOT_VERIFIED.

## Root cause resolved

The previous blocker was that `AgentOrchestrator.dispatch` and `sendPrepared` sent prompts without taking the workspace hold used by the TEST_ONLY formal verifier. `FAKE_ACCEPTANCE_WRITER_FENCE_UNBOUND` correctly refused to issue a proof.

Managed writers now use the same `workspace_fences` row and SQLite database as `FakeAcceptanceProofHost` (migration 010, no new migration). A writer hold is acquired after the operation is durable and before the dispatch row or any external prompt; `sendPrepared` re-attaches to the exact persisted owner before sending. The hold binds workspace identity, Project, Task, Attempt, execution generation, Operation and Session. Acceptance takes the same row, so parent/child and different-key invocations cannot interleave.

Release requires an observed ACP `session/close` (`CLOSED`) plus a settled `SUCCEEDED`/`FAILED` operation. Timeout, lost response, disconnect, unconfirmed cancellation and UNKNOWN keep the hold. A restart releases only two provable windows: a never-sent `PREPARED` operation with `dispatchCount = 0`, and a settled operation whose session is already `CLOSED`. Everything else is quarantined; a verifier hold left by a crashed composition is quarantined, never unlocked by time. See ADR 0016.

## Formal capability

`FakeFormalAcceptance` now runs Integration, Milestone and Project layers through the trusted host proof. The proof binds contract, coverage, policy, snapshot hashes, task attempt/acceptance heads, a five-file manifest and exit codes of the fixed `json-artifacts-v1` and `mini-cli-v1` checks. `CHECKS_PASSED` is never treated as `ACCEPTED`. Project returns `READY_FOR_HUMAN_ACCEPTANCE`; authenticated human approval is not claimed.

Immutable records and `delivery.fake_formal_recorded` events survive a new database connection. Current effectiveness is computed separately from history and turns `STALE` when a delivered file changes. Goal Map never reports a task `VERIFIED` from workspace bytes and keeps `projectDelivery = UNKNOWN`.

## Verification

Targeted: 7/7 new writer-fence behaviours, 4/4 recovery windows, 1/1 four-round Mini Project vertical chain, 1/1 30-file project rejection, 26/26 affected existing Agent/delivery/fence tests. Full suite: 1035/1036 passed, 1 environment-only failure (`phase3b1-workspace` requires a `git` executable; `spawnSync git ENOENT`). `npm run test` itself cannot run its SDK patch prerequisite in this environment because git is absent; the same `node --test` command was run directly after the SDK patch was confirmed applied. Build and typecheck passed. Migration 001–010, package.json and package-lock.json are unchanged (13/13 hashes match); 104/104 protected test+migration baseline hashes match.

## Remaining limits

The fence is one SQLite database and one trusted host process. It does not exclude manual edits, other databases, external processes or real OS-level writers. Real DSH must remain BLOCKED until its writers prove the same hold and quiescence. No cross-database lock, Night Dev, autonomous cross-task dispatch or real model call was added.
