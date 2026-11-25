# Phase 4C-1 — Real DSH Parallel Sessions

STATUS: **PASS — controlled local-provider scope.**

This document covers Batch A: two real DSH ACP Sessions executing Builder
work in independent Git Worktrees at the same time under the existing
AgentFlow control plane.

## Runtime shape

- Real DSH: `@deepseek-ai/dsh@0.2.2-rc.1`, isolated `DSH_HOME`, profile `acp`.
- One DSH OS process hosts multiple concurrent ACP sessions. Batch A proves
  session concurrency, not multi-OS-process DSH scheduling.
- Every Builder Session is created by `TaskContinuationDriver` through
  `AgentOrchestrator`; the test never prompts B or C directly.
- The only model endpoint is the loopback fixture. No public provider is
  contacted and no credential value is read.

## Test DAG

```text
A (files) ──► B (files2)
          └─► C (files3)
```

The driver starts only A. When A reaches `COMPLETED`, the EventEngine releases
B and C; `maxConcurrentTasks = 2` selects both. B and C therefore run on the
same base commit in separate Worktrees.

## Worktree and workspace binding

- Repository: a fresh temporary Git repository created for the test.
- Worktrees: `<root>/worktrees/files`, `files2`, `files3`.
- B and C base commits were identical and equal to the approved base commit.
- Session aliases are `wt-files`, `wt-files2`, `wt-files3`; the local
  authorization is multi-alias (`workspace_aliases`) so each Session is
  checked against the exact worktree alias and root.
- The Git diff of each Worktree contains only its own `<taskKey>.json`.
- Writer Fences were all `RELEASED` only after confirmed Session close and
  settled operations.

## Real tool path

- The loopback Anthropic Messages fixture emits a real `write` tool call per
  Builder invocation.
- DSH executes the write with `sandbox_permissions: workspace-write`; the
  standing sandbox is `read-only`, so DSH asks for approval before the side
  effect.
- AgentFlow's permission policy reads the already-received tool update
  (`write`, target path) and returns `allow_once` for the approved worktree.
- Files are created by DSH's write tool, not by the fixture. The final model
  text only declares the artifact URI/hash; the authorized collector reads the
  real file and validates the hash.
- Each Session is closed by the adapter; no Session stayed `OPEN`.

## Observed Batch A facts

From `.test-data/phase4c1/batch-a-result.json`:

| Item | Value |
| --- | --- |
| DSH version / process | `0.2.2-rc.1`, one real DSH child process |
| Tasks | 3/3 `COMPLETED`, all Task Gates `ACCEPTED` |
| Sessions | 6 (3 Tasks × initial + bounded repair round) |
| Builder Provider requests | 12 (2 per Builder invocation) |
| Provider Gateway requests | 15 (PM/Planner/Reviewer) |
| Tool calls / results | 6 / 6 `write` |
| Permission decisions | 6 × `allow_once` |
| Artifacts | 6 real JSON files |
| Worktree diffs | one approved file per Task; no cross-Task edits |
| B/C request intervals | overlap (`14.461–17.630` vs `14.673–17.675`) |
| Maximum measured concurrency | 2 |
| Fences | all `RELEASED` |
| Settlement | all external operations settled; no pending operation |
| Paid cost | 0 (local loopback only) |

The contract requires two Builder dispatches and five model invocations per
Task. The first Gate is therefore `INCOMPLETE`; the driver's existing bounded
repair loop performs a second Builder round automatically. This is the
approved Phase 3B contract, not a manual workaround.

## Reproduce

```powershell
$env:PHASE4C1_REAL_DSH='1'
node --test --test-concurrency=1 --test-name-pattern "Batch A" dist/tests/live/phase4c1-real-dsh.test.js
```

## Limitations

- Reads are not confined by the current DSH file sandbox; no OS-level read
  isolation is claimed.
- Concurrent sessions share one DSH process; concurrent multi-process DSH
  workers are not verified.
- The local fixture has no LLM reasoning capability; it produces deterministic
  protocol responses only.
