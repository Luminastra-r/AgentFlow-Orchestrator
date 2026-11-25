# Phase 4C-1 — Five-Task E2E and Cross-Window Recovery

STATUS: **PASS — controlled local-provider scope.**

This document covers Batch B and Batch C. The run uses real DSH for every
Builder Task; PM, Planner and Reviewer use the existing MODEL_GATEWAY path
against a deterministic local Chat Completions fixture.

## Five-Task DAG

```text
A=files
├─► B=files2 ─┐
└─► C=files3 ─┴─► Integration ─► D=files4 ─► E=files5 ─► Project acceptance
```

- A produces `files.json`, B `files2.json`, C `files3.json`, D `files4.json`,
  E `files5.json`.
- D carries the approved `integrationGate`, so it cannot start until A/B/C are
  merged and the Integration check is accepted.
- E follows D through the ordinary Task dependency rule.
- Milestones: `MODEL` (A/B), `FEATURE` (C/D), `DELIVERY` (E).

## One start, no per-Task prompts

The host process calls `continuation.start()` exactly once. From there the
EventEngine/continuation driver:

1. creates the Attempt,
2. provisions the Worktree,
3. creates the real DSH Session,
4. sends the ACP Prompt,
5. processes tool Permission,
6. collects real files,
7. runs the fixed artifact check,
8. runs Reviewer and the original Task Gate,
9. commits the accepted Task branch,
10. releases the next READY Tasks.

`humanPrompts` in the result is **0**. No test code sends a second Task prompt.
The approved execution contract requires two Builder dispatches and five model
invocations per Task; the driver's existing bounded repair loop supplies the
second Builder round automatically when the first Gate is `INCOMPLETE`.

## Roles and model routing

- PM and Planner: `MODEL_GATEWAY` against the local deterministic gateway.
- Builder: `AGENT_ADAPTER` via real DSH + loopback Anthropic Messages fixture.
- Reviewer: `MODEL_GATEWAY`; verdicts are bound to the actual `ROLE_RESULT_SET`
  evidence id and snapshot digest.
- The Builder Agent Profile's `defaultModel` is the exact ACP opaque value
  `["deepseek-official","deepseek-flash"]`; the model registry profile uses the
  same `provider_model_id`, so the existing model-route check passes.

## Integration

- After A/B/C Gate acceptance, `GitIntegrationCoordinator` merges the real
  Task commits into the integration worktree in approved DAG order.
- The configured integration check (`node -e ...`) runs in the integration
  worktree against the collected artifacts.
- The Integration acceptance records merge commit, tree hash, manifest and
  check result.
- D then starts from the integration head; E follows D.

## Formal acceptance

Phase 3B's formal acceptance proof implementation was reused. It now supports a
second trust label, `LOCAL_PROVIDER_TEST`, in addition to the original
`TEST_ONLY_FAKE_HOST`:

- the proof host still holds the real integration-worktree Fence,
- `issue()` still re-verifies approved policy/coverage/snapshot/task heads,
- the fixed `json-artifacts-v1` and `mini-cli-v1` checks still execute in the
  integration worktree,
- the Proof scope must match the host proof scope,
- Project status is `READY_FOR_HUMAN_ACCEPTANCE`; no human approval is claimed.

This is a controlled local-provider acceptance, not production acceptance.

## Batch B observed facts

From `.test-data/phase4c1/batch-b-result.json`:

| Item | Value |
| --- | --- |
| Tasks | 5/5 `COMPLETED`, all accepted |
| Real DSH Sessions | 10 (five Tasks × initial + repair) |
| Builder Provider requests | 20 |
| Gateway requests (PM/Planner/Reviewer) | 25 |
| Tool calls / results | 10 / 10 `write` |
| Permission decisions | 10 × `allow_once` |
| Artifacts | 10 (two per Task, latest accepted) |
| Integration | `ACCEPTED`, head `f7a80bf8…`, tree `5ec88fea…` |
| Formal status | `READY_FOR_HUMAN_ACCEPTANCE` |
| External operations | 35, all settled |
| Sessions | all `CLOSED` |
| Human per-Task prompts | 0 |
| Simulated ledger cost | `DEFINED`, simulated, role/task attributed |
| DSH usage | `DSH_RECORDED` for every Builder Session |
| Paid provider cost | 0 |

## Batch C cross-process, cross-window

Two separate `node` processes run the same durable project:

Process 1 (`clockStart 2026-11-10T02:00:00Z`, PEAK):

- starts the five-Task project once,
- completes A/B/C (6 Sessions, 12 Builder requests, 6 permissions),
- Integration is `ACCEPTED`,
- D reaches `READY` and the cost policy returns `DEFER_UNTIL` at
  `2026-11-10T04:00:00Z`,
- no Attempt or Operation is created for D,
- the process exits normally.

Process 2 (`clockStart 2026-11-10T04:00:01Z`, OFF_PEAK):

- opens the same SQLite database with a separate Host composition,
- starts a new real DSH process (different PID),
- the Timer/cost review starts D,
- D and E run through real DSH (4 new Sessions, 8 Builder requests),
- Integration remains accepted; Formal/Milestone/Project acceptance reaches
  `READY_FOR_HUMAN_ACCEPTANCE`,
- cost report shows 3 peak starts and 2 discount starts, 5 accepted Tasks,
  utilization 0.4.

Observed PIDs are different across windows (`pid` and `dshPid`), proving the
recovery is process-level, not object re-instantiation. No UNKNOWN request is
created in the happy path; the existing 1096-test suite continues to cover the
UNKNOWN/no-resend paths.

## Evidence

`.test-data/phase4c1/` contains:

- `batch-a-result.json`, `batch-a-config.json`, `batch-a.patch.yml`, `batch-a.db`
- `batch-b-result.json`, `batch-b-config.json`, `batch-b.patch.yml`, `batch-b.db`
- `batch-c-window-1-result.json`, `batch-c-window-2-result.json`, configs and
  `batch-c.db`
- evidence blobs for each run

## Reproduce

```powershell
$env:PHASE4C1_REAL_DSH='1'
node --test --test-concurrency=1 dist/tests/live/phase4c1-real-dsh.test.js
```

This suite is opt-in and is not part of `npm test`.

## Limitations

- One DSH OS process hosts concurrent Sessions in Batch A/B; concurrent
  multi-process DSH scheduling is not verified.
- Reads are not OS-confined; no production sandbox claim.
- The model responses are deterministic; no real LLM reasoning is claimed.
- Simulated ledger cost covers the MODEL_GATEWAY roles, not DSH's local
  provider requests; DSH usage is reported separately as `DSH_RECORDED`.
