# Phase 3B-2A E2E

Scope: TEST_ONLY Fake Host. All results below come from the real application services (`composeRuntimeHost`, `EventEngine`, `RoleInvocationService`, `HandoffDeliveryService`, `AgentOrchestrator`, Fake ACP peer, Evidence Gate, shared Workspace Fence). No manual per-Task dispatch was used.

## A → B automatic continuation

Plan: two approved Tasks. `files` has no predecessor; `files2` depends on `files`. The test calls `start()` exactly once.

Observed:

1. Before the trigger, `files` is `READY`, `files2` is `PENDING`, and zero attempts or dispatches exist (durable Ready state with nothing in flight).
2. The driver creates the Builder Attempt and Session, obtains the Writer Fence, assembles PM → Planner → Builder context, and delivers through the existing handoff queue.
3. The Fake ACP peer writes the artifact, the authorized Collector records `FILE_ARTIFACT` + `FILE_MANIFEST`, the deterministic check records `TEST_REPORT`, the Reviewer requests one repair, the repair round is delivered, and the original Gate accepts.
4. `task.completed` is persisted; the readiness consumer marks `files2` `READY`; the wake signal starts the next Task.
5. `files2` completes the same chain without a second instruction.

Evidence: 2/2 Tasks `COMPLETED` with acceptance ids; 4 settled Fake ACP dispatches; each Task has an initial and a repaired round; the Writer Fence generation equals the dispatch count and ends `RELEASED`; `attempt.created` for `files2` appears after `task.completed` for `files` in event order.

Reliability checks in the same scenario:

- Replaying `task.completed` with fresh consumer keys yields no transitions and no new Attempt or Dispatch (B-T1).
- Re-running the terminal observation pump, event tick and driver pump adds no Evidence, Gate result or ledger entry (B-T7).
- A `response-lost` Fake peer yields one `UNKNOWN` `AGENT_DISPATCH` at `dispatchCount = 1`; after further pumps no resend appears (B-T3).
- A project paused before the start creates no Attempt, Dispatch or Operation (B-T6).

## Five-Task DAG

```
        files
       /     \
  files2     files3
       \     /
       files4
          |
       files5
          |
   Project evaluation
```

Result in 19.5 s from one `start()`:

- `files` completes first.
- `files2` and `files3` both become `READY`; the deterministic single-slot policy runs `files2` then `files3`. Their `attempt.created` events both follow `task.completed` for `files`.
- `files4` starts only after both `files2` and `files3` complete.
- `files5` starts after `files4` completes.
- 5/5 Tasks `COMPLETED` with original Gate acceptances; 10 `AGENT_DISPATCH` and 25 `MODEL_INVOCATION` operations, all `SUCCEEDED`; 10 Writer Fence generations, all released; ledger entries exist.
- Coverage validation is valid over the five accepted artifacts; the approved snapshot observation is `OBSERVED`.
- Formal Integration `ACCEPTED`; `MODEL`, `FEATURE`, `DELIVERY` milestones `ACCEPTED`; Project `READY_FOR_HUMAN_ACCEPTANCE`.
- Manual prompts after the start: **0**. Role prompts issued by the driver: 35 (PM, Planner, Builder and Reviewer/repair per Task).

## Partial failure and plan isolation

- Task `files2` is given an unsupported required check. It becomes `BLOCKED` with a bounded failure reason and no attempt is created.
- Independent `files3` continues and completes. `files4` and `files5` remain `PENDING` with no attempt.
- A new approved PlanVersion v3 is activated after the old Tasks settle; replaying the v2 `task.completed` event produces no `READY`, `DISPATCHING` or `attempt.created` records in v3 (B-T4/T5).

## Boundaries

Fake only. No real DSH, real LLM, multi-worktree parallelism, Night Dev or authenticated human approval. The single-slot policy and same-workspace serialization are phase constraints, not a proof of production throughput.
