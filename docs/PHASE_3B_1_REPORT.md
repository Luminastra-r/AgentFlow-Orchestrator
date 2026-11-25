# Phase 3B-1 implementation status

Current status: PASS for the controlled Fake Host scope (Goal-Driven Layered Acceptance). Real DSH, real Agent execution, production identity, autonomous cross-task dispatch and Night Dev remain BLOCKED / NOT_VERIFIED. Earlier sections below are chronological records of the partial states; the final section states the current facts.

The delivery contract helper validates a contract hash marker in the current approved PlanVersion and checks its snapshot hash. Existing approval is a trusted internal command with an actor string, not authenticated human identity. It neither persists standalone contracts nor establishes correctness of policy references. `tracePlan` reads existing task, attempt, evidence and gate references; it is a partial projection, not complete criterion-level traceability. `goalMap` is read-only and deliberately does not claim project delivery or current artifact verification.

The Skill workflow module checks pinned local bytes, invocation metadata and supplied role/context authorization. It is an admission helper, not a skill execution engine. Its project policy must be supplied and verified by a trusted host; it is not currently wired into the host. The workspace module offers read-only Git preflight and conservative declared-scope diagnostics. These are point-in-time checks, not locks or an OS sandbox. The current project is not a Git worktree; temporary repositories used by tests do not prove real project worktree operation.

Existing ExecutionGate remains the task authority. An explicit integration gap evaluation records INCOMPLETE through the existing transaction receipt and project event. A separate host-configured historical check runs a real command and checks accepted artifact hashes before and after; CHECKS_PASSED is not formal acceptance, since the workspace and environment are not locked and requirement coverage is not proven. Milestone and project gap evaluations also record INCOMPLETE without changing business state. No integration, milestone or project acceptance pass is established by these helpers. In particular, accepted task evidence does not yet attest that all artifacts were incorporated into one integrated baseline. A deterministic command exit code alone would not prove that link. The required host-attested baseline, independent currentness recheck, durable layered acceptance records, events and Mini Project scenarios remain outstanding. No cross-task dispatch or real DSH/LLM was added.

See PHASE_3B_1_DOMAIN_REUSE.md for the design boundary. Independent review found policy binding and workspace uncertainty needed fail-closed handling; fixes are validated separately. Existing 001–009 migrations are not intentionally edited and no 010 is added in this work.



## Verification update

Full suite with local junction/loopback access and test concurrency 4: 1011 tests passed, 0 failed, 0 skipped. Build and typecheck passed. SHA-256 comparison of the 89 baseline entries (original tests, migrations 001–009, package and lockfile) found no changes. The historical integration check now uses an execution claim and defaults to denying calls without a trusted host authorization callback; unresolved claims do not automatically run again. The callback remains a same-process trust boundary, not a host integration or independent security gate. Different keys still lack a shared workspace lock, and timeout cannot establish process-tree quiescence. Positive Integration, Milestone and Project acceptance and the Mini Project remain unimplemented.

Latest regression after the partial Mini Project scenario: 1012/1012 passed, 0 failed or skipped, with concurrency 4; build and typecheck passed. The original 89 baseline entries still match their SHA-256 hashes. The Mini Project test prepares files directly rather than running Fake Workers and cannot prove full vertical acceptance. A strict read-only CLI remains deferred because the existing SQLite unit of work uses BEGIN IMMEDIATE and the evidence-file constructor can create a directory. Integration command execution remains experimental and unwired; it is deliberately not exported from the package entry point, and requires a trusted same-process authorization callback. Independent review found different-key workspace concurrency and process-tree quiescence remain unresolved.

## Acceptance closure continuation — PARTIAL

The 1012-test baseline passed before changes. Latest full regression: 1021 passed, 0 failed, 0 skipped; build and typecheck passed with concurrency 4. Original 97 protected test/migration/package file hashes are unchanged. An intermediate full run had two failures because adding 010 to the default sequence violated legacy assertions fixed at nine migrations, plus one local transport UNKNOWN. The original tests were preserved; 010 is now explicitly opt-in through acceptanceMigrations while the host remains on 009, and the affected tests plus final full suite passed. An 010-upgraded database is not yet supported by the default host migration path.

Added a same-database durable workspace fence with canonical identity, parent/child conflict checks, generation and permanent conservative quarantine; it is not wired into the host or process execution. It cannot govern a different SQLite database, external writers or stale OS processes; release is a trusted-host action without built-in quiescence proof. Added approved stable criterion coverage with runtime evidence bindings and a point-in-time snapshot observer. A real Fake ACP single-Task test exercises collector, Node check, ResultSet, Reviewer, Gate, coverage and snapshot tampering. Separate five-Task FakeAgent tests do not form the Mini CLI vertical chain. The new observations are not formal acceptance.

| Required question | Result |
|---|---|
| 1 Formal Integration positive acceptance | No. |
| 2 All required task results proved in one integration | No. |
| 3 Integrated baseline can be revalidated | Partial point-in-time file observation only; no trusted baseline. |
| 4 Different keys on same workspace controlled | Partial same-database fence only; not wired, no cross-database control. |
| 5 Trusted process quiescence | Existing Task ResultSet has scoped Fake evidence; no integration process-tree proof. |
| 6 Unknown quiescence blocks positive acceptance | Yes; no positive formal integration path exists. |
| 7 Formal execution passes Host authorization | No formal path exists; experimental checker is unwired. |
| 8 Milestone positive acceptance | No layered acceptance. |
| 9 Project positive technical acceptance | No. |
| 10 Human approval boundary | Preserved by not asserting authenticated approval; no real identity integration. |
| 11 Mini Project through Fake Worker and Task Gate | Partial separate scenarios; not a complete Mini CLI chain. |
| 12 Formal Evidence chain | Task chain exists; no complete integration-to-project chain. |
| 13 Failure, repair, success, staleness | Partial separate scenarios, not formal four-layer closure. |
| 14 Goal Map current formal acceptance | No; conservative UNKNOWN. |
| 15 30-file rejection | Existing Task-level regression passes; new complete project-level regression not implemented. |
| 16 Original 1012 tests retained | Yes, protected hashes unchanged. |
| 17 Real DSH/LLM | Not used. |
| 18 Cross-task autonomous continuation/Night Dev | Not implemented. |

Independent read-only review found workspace fencing limited to same DB, no host-enforced quiescence, TOCTOU and no proof that observed bytes are integrated provenance. These are unresolved, not accepted risk for a formal PASS. Next work is trusted host/managed workspace fencing and process supervision, content-addressed baseline with approved criterion and task-result bindings, immutable formal acceptance and scoped revalidation, then one full Fake Worker Mini Project and 30-file project-level regression. Phase 3B-2 remains deferred.

## Final closure: writer fence bound — PASS (controlled Fake scope)

The managed writer path and the TEST_ONLY formal verifier now share one durable SQLite `workspace_fences` row (migration 010, unchanged; no 011). `AgentOrchestrator.dispatch` acquires after the operation is durable and before any external prompt; `sendPrepared` attaches to the exact persisted owner or acquires before sending. The owner binds Project, Task, Attempt, execution generation, Operation and Session. Acceptance takes the same row, so writer-vs-verifier, writer-vs-writer, parent/child and different-key conflicts all fail closed. Release requires an observed ACP close plus a settled operation; UNKNOWN, timeout, lost response, disconnect and unconfirmed cancellation keep the hold. Binding recovery releases only a provably unsent `PREPARED`/`dispatchCount = 0` operation or a settled operation with a closed session; the rest is quarantined, and verifier holds left by a crashed composition are quarantined. See ADR 0016.

`composeRuntimeHost` binds the writer fence only when the Agent store proves it shares the same database; otherwise `issue` continues to return `FAKE_ACCEPTANCE_WRITER_FENCE_UNBOUND`. Formal Integration, three Milestone records and Project `READY_FOR_HUMAN_ACCEPTANCE` were reached through the trusted proof in the five-task Mini Project. Four project rounds (syntax failure, missing feature, repair success, post-acceptance stale) pass; the 30-file project-level rejection also passes, including formal-service rejection, retained Incident and no new PlanVersion.

Verification: targeted L1 = 7/7 writer fence, 4/4 recovery, 1/1 thirty-file, 26/26 affected existing Agent/delivery/fence tests. L2 = 1/1 full Mini Project vertical chain. L3 full suite = 1036 tests, 1035 passed, 1 failed, 0 skipped; the single failure is `phase3b1-workspace` "preflight reads clean and dirty temporary repository" with `spawnSync git ENOENT` because this environment has no git executable, and it is unrelated to this change. `npm run test` cannot execute its SDK patch prerequisite here for the same missing-git reason; the identical `node --test` command was run directly after confirming the SDK patch was already applied. Build and typecheck passed. Migration 001–010, package.json and package-lock.json are unchanged (13/13 hashes). 104/104 protected test+migration baseline hashes are unchanged.

Still not demonstrated: Real DSH/Agent execution, production identity for human approval, cross-database or OS-level writer exclusion, process-tree quiescence beyond the Fake peer, cross-task autonomous dispatch, dynamic replanning and Night Dev. These remain BLOCKED or NOT_VERIFIED.

