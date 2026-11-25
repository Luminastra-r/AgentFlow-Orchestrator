# Metering coverage

Overall **PARTIAL**. Source audit and SDK protocol verification are separate from execution of the full Harness scheduler and its plugins.

| Path | Proxy / Usage | Role attribution | Verification |
| --- | --- | --- | --- |
| Main | SDK fixture covered | credential-bound | real patched SDK + Fake Provider |
| In-process child | SDK fixture covered | parent/child credential as explicitly minted | simulated scheduling; source inheritance inspected |
| Subagent | SDK fixture covered for in-process model requests | credential-bound | SDK fixture; external backend not covered |
| Compaction / automatic summary | SDK fixture covered | configured credential | source route selection + simulated summary request |
| DSH recovery retry | each POST has a new Operation | credential-bound | explicit retry-request scenario; full recovery plugin not executed |
| SDK internal retry | disabled, as in DSH source | each received POST would be distinct | SDK maxRetries=0; no hidden resend in failure tests |
| Background / title | SDK fixture covered | explicit helper credential | source independent title route + SDK scenario |
| Session resume | subsequent SDK requests covered | explicit current credential | no claim of running persisted Harness resume |
| External ACP/SDK/Codex/Claude/OAR child | NOT PROVEN | unknown unless independently configured | preflight rejects external backends |
| Arbitrary plugin / independent direct HTTP | NOT PROVEN | unknown | preflight rejects unknown declared paths; OS enforcement absent |

Project A fixture: PM 2, Planner 3, Builder main 5, child 4, compaction 2, explicit retry request 1 = 17 actual SDK POSTs to proxy and 17 upstream Fake Provider requests. Every call has independent Operation, Usage Evidence and original-ledger settlement. Fake cost 270 units each, total4590, held0. Role totals PM540, Planner810, Builder3240; Task/Attempt bindings are checked. These are synthetic counts/prices, not a real bill or execution of role Agents.

Passing these SDK scenarios does not establish that every installed DSH background module routes identically. No global PASS while external/unknown paths remain unproven. Native configuration and runtime exit inventory must be checked during future authorized deployment.

Source revalidation includes both first-prompt and experimental all-prompts title strategies through executeSessionTitleLlm; full plugin scheduling is still unexecuted. Native Messages file-recovery retries are outside the selected Chat deployment and must remain disabled/rejected there.
