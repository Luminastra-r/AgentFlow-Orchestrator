# Phase 4C-1 report

PHASE: 4C-1 — Real DSH Multi-Task Autonomous Delivery, Local Provider Scope

STATUS: **PASS — Phase 4C-1, Real DSH Autonomous Project Execution, Controlled Local Provider Scope**

`LIVE_PROVIDER_CANARY_PENDING` remains for real public-provider execution.
This phase produced **zero paid provider requests** and **zero provider cost**.

## Real DSH execution

- DSH `@deepseek-ai/dsh@0.2.2-rc.1`; isolated `DSH_HOME`; no DSH source
  modification.
- Batch A: two real ACP Sessions executed overlapping Builder work in two
  independent Git Worktrees. B/C request intervals overlapped; measured
  concurrency = 2; base commits matched; diffs contained only the approved
  per-Task artifact.
- Batch B: one `continuation.start()` drove five Tasks through real DSH
  Builder Sessions, PM/Planner/Reviewer model-gateway invocations, real tool
  Permission, real file writes, Git commits, Integration and formal Project
  acceptance.
- Batch C: two separate Node host processes and two separate DSH processes
  continued the same project across a fake price-window boundary. Process 1
  completed A/B/C and held D with no Attempt/Operation; process 2 started D/E
  and reached `READY_FOR_HUMAN_ACCEPTANCE`.
- Builder side effects came from DSH's `write` tool, never from fixture code.
  The fixture only produced deterministic protocol responses and declared the
  artifact URI/hash; the collector read and hashed the real file.
- Permission ordering observed from real DSH: tool update before
  `session/request_permission`; the policy decided on the observed `write`
  target before DSH executed the side effect.
- Batch B facts: 5/5 Task Gates ACCEPTED; 10 real DSH Sessions; 20 Builder
  Provider requests; 10 tool calls and results; 10 `allow_once` decisions;
  Integration `ACCEPTED`; Project `READY_FOR_HUMAN_ACCEPTANCE`.
- Batch C facts: window 1 — 3 completed Tasks, Integration accepted, D
  `DEFER_UNTIL 2026-11-10T04:00:00Z`, zero D Attempts; window 2 — 5/5 accepted,
  formal ready, 3 peak starts + 2 discount starts.

## Provider and billing

- Provider type: `LOCAL_TEST` on `127.0.0.1`; official DSH config keys only
  (`baseURL`, `apiKeyEnv`, `maxTokens`, `retryPolicy`, `models`); fixture
  rejects any foreign credential.
- All Builder Provider requests were made by DSH's `llm-deepseek` transport.
  AgentFlow ModelGateway remains `BYPASSED` for the Builder path.
- Usage: DSH-owned session log, class `DSH_RECORDED`; every Builder Session
  reported usage. No Provider Request ID exists.
- Cost: no `PROVIDER_REPORTED`, no settled Ledger charge, no public request.
  Model-gateway role cost in the cost report is simulated and labelled.
- `LIVE_PROVIDER_CANARY_PENDING` is unchanged. A real paid canary still
  requires explicit provider/model/credential/budget authorization and an
  attested external account limit.

## Runtime and safety

- Sessions: all measured Sessions reached `CLOSED`; all external operations
  settled; no pending/UNKNOWN operation remained in the happy E2E.
- Writer Fences: RELEASED only for closed Sessions with settled operations.
- Worktrees: real Git worktrees, distinct paths, identical base commit for
  B/C, approved file-only diffs.
- Integration: real Git merges, real commit/tree identities, real Node check.
- Formal acceptance: existing Phase 3B proof implementation extended with
  `LOCAL_PROVIDER_TEST` trust scope; it holds the real integration Worktree
  Fence and re-verifies contract/coverage/policy/snapshot/task heads. Project
  stops at `READY_FOR_HUMAN_ACCEPTANCE`; no human approval is fabricated.
- UNKNOWN/no-resend: existing durable Operation and recovery behavior remains
  covered by the retained test suite; the happy E2E created no UNKNOWN request.

## Verification

- `npm run typecheck`: PASS.
- `npm test`: **1096/1096 PASS**, concurrency 4.
- Real DSH opt-in suite: **3/3 PASS** (Batch A, Batch B, Batch C), separate
  from `npm test`.
- Migrations `001`–`010` unchanged; no `011`.
- Original 1096 tests retained; no real provider test added to the default
  suite.

## Non-claims

This is **not**:
- Real DeepSeek model autonomous delivery PASS;
- real billing PASS;
- production Night Dev PASS;
- production OS security PASS;
- concurrent multi-OS-process DSH scheduling PASS.

Reads are not OS-confined; the local model fixture has no real LLM reasoning.
The concurrent DSH Sessions in Batch A/B share one DSH OS process.

## Unresolved

- Real public-provider canary and bill reconciliation.
- Production OS-level read/write isolation.
- Concurrent multi-OS-process DSH workers.
- Real multi-day unattended operation.
- Authenticated final human acceptance.

## Artifacts

- Batch A detail: `docs/PHASE_4C_1_REAL_DSH_PARALLEL.md`
- Batch B/C detail: `docs/PHASE_4C_1_E2E.md`
- Results/DB/evidence: `.test-data/phase4c1/`
- Opt-in test: `tests/live/phase4c1-real-dsh.test.ts`
- Harness: `tests/fixtures/phase4c1-host-process.ts`,
  `tests/fixtures/phase4c1-model-servers.ts`,
  `tests/fixtures/phase4c1-scenario.ts`
