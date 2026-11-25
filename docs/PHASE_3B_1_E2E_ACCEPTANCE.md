# Phase 3B-1 Mini Project: partial test

`tests/integration/phase3b1-mini-project.test.ts` creates an isolated temporary CLI and actual SQLite plan with three milestones. It runs a broken CLI, a CLI missing completion, and a repaired CLI with add/list/complete and cross-process persistence. The project and each milestone remain INCOMPLETE via the gap evaluators. This verifies that successful local behavior or task counts do not automatically claim delivery.

The test directly prepares the CLI files. It does not run each task through the existing Fake cross-role Worker, does not establish accepted Task Artifact Evidence or positive integration/milestone acceptance, and does not demonstrate staleness propagation. It is not the full required Fake Project vertical acceptance. The 30-file legacy regression remains in the existing suite; new project-level 30-file acceptance and map assertions are not implemented.
