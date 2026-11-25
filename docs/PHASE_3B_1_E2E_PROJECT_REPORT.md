# Phase 3B-1 E2E project report: partial

One approved PlanVersion with five Tasks and three Milestones has been exercised through the existing FakeAgent and original ExecutionGate; each Task acquired evidence and passed the Task Gate. The FakeAgent's test evidence is simulated and its output is evidence JSON, not the full CLI project.

Separately, a single approved Task uses the existing Fake ACP worker to write a JSON file. The authorized collector, actual local Node check, ResultSet, Reviewer and original Gate produce accepted Task evidence. Its plan binds a stable coverage hash; the coverage validator resolves actual collector/test evidence after execution. The snapshot observer reads the real file, returns OBSERVED, and returns UNVERIFIED after tampering while retaining the historical Task result. OBSERVED is not acceptance.

The Mini CLI failure/missing-feature/repair test remains separate and prepares CLI files directly. These tests do not form one multi-task Fake Worker→integrated baseline→formal Integration→Milestone→Project acceptance chain. No positive formal acceptance or acceptance staleness propagation has been demonstrated; no Fake Project PASS is claimed. Existing 30-file regression remains in the suite; project-level acceptance assertions are outstanding.
