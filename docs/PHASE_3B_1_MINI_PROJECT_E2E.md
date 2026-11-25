# Mini Project E2E: four rounds completed in the controlled Fake Host

Scope: TEST_ONLY_FAKE_HOST. Five tasks of one approved plan produce a Mini Task Manager CLI through a Fake ACP peer, the authorized Collector, a real Node check, a Fake Reviewer, ResultSet, Criterion Coverage, the original Task Gate and the three formal delivery layers. No real DSH or LLM is used.

## Rounds

1. Syntax failure — `files2` initially emits `const broken = ;`. The local `node --check storage.cjs` fails, the initial Task Gate submission is not `ACCEPTED`, `recordDeliveryGap` is `INCOMPLETE`, and `FakeFormalAcceptance.issue` / `.project` reject with a `FAKE_*` code before any proof exists.
2. Missing feature — `files3` initially emits a CLI without `complete`. `add test` succeeds, `complete 0` fails, the Task Gate is not `ACCEPTED`, the project gap is `INCOMPLETE`, and the formal service rejects again.
3. Repair success — every task runs Collector → Node check → Reviewer repair → ResultSet → original Gate. `validateCriterionCoverage` is valid, `observeApprovedSnapshot` is `OBSERVED`, and the host proof binds five files and both fixed checks. Integration and `MODEL`, `FEATURE`, `DELIVERY` milestones are `ACCEPTED`; the project is `READY_FOR_HUMAN_ACCEPTANCE`. The proof holds the shared workspace fence for the whole layered commit.
4. Post-acceptance change — editing delivered `files2.json` turns `currentEffectiveness` to `STALE` and the map projection to `STALE`, while the immutable `READY_FOR_HUMAN_ACCEPTANCE` history and the five `delivery.fake_formal_recorded` events remain readable after reopening the database. Restoring the original bytes returns `CURRENT`; the explicit release lets a later writer and verifier use the workspace.

## Fence behaviour during the chain

Each builder dispatch takes the workspace hold before its prompt and releases it only after the ACP session close and a settled operation, so the next task can proceed. Acceptance takes the same hold; while it is held a new writer is rejected with `WORKSPACE_BUSY` and no dispatch row or file change is registered. A lost execution keeps the hold, and a simulated restart quarantines it. A stale execution generation or inactive plan version acquires nothing and sends nothing.

The 30-file self-report regression is separate: without required Evidence the Task cannot pass, Integration/Milestone/Project gap records are `INCOMPLETE`, the formal service rejects, no new PlanVersion is approved, Goal Map does not show `VERIFIED` and the Incident is retained.

## Boundaries

Fake scope only. Manual edits, other SQLite databases and external processes are outside the fence. Real DSH delivery remains BLOCKED.
