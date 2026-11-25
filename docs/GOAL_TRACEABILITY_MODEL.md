# Goal traceability: current boundary

The existing approved plan binds Task requirement IDs, Task dependency edges, Milestone task keys and criteria. `tracePlan` reads those links and current Attempt, Gate and Evidence records, reports missing milestone ownership, missing evidence requirements or trusted evidence, missing planned requirements and mismatched evidence scope. It returns reverse requirement-to-task and task-to-evidence references. Records remain owned by the existing execution store. The projection is read-only.

Requirements and criteria are currently text, not separately identified, versioned deliverable-to-criterion-to-evidence links. Optional versus required deliverables, independent integration criteria, full reverse evidence-to-contract links and complete cross-version diagnostics are not implemented. A blob integrity check does not prove current workspace artifacts. No project acceptance is inferred from trace coverage.
