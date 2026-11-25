# Handoff dispatch recovery — Phase03A-1B.1

The opt-in `ATOMIC_V1` Invocation path uses the existing SQLite transaction, Operation, command receipts and EventEngine. It does not introduce a second outbox or execution state machine. Legacy03A-1B claims remain inspectable and are not silently converted into resend authorization.

Within one transaction, the service records the stable Invocation claim, the unique Handoff-to-Invocation binding, the original Operation in PREPARED, existing ModelJournal/Budget reservation or Agent dispatch mapping, the reference-only dispatch intent and the requested event. An uncommitted process exit rolls back these facts together. Intent stores effective timeout/output/profile and exact request hash plus Context/Session/dispatch references; it does not duplicate complete prompts. Recovery reconstructs the exact input from immutable Role/Context and approved Task data, then verifies the hash.

| Durable fact | Recovery action |
| --- | --- |
| Transaction rolled back, no claim or operation | Original approved event may prepare normally; nothing was sent through this path |
| PREPARED, dispatchCount=0, dispatchStartedAt=null | Revalidate Role/Context/Plan/permission/Host; continue the same Operation |
| DISPATCHING or later nonterminal | Original Operation recovery expires the lease into UNKNOWN; no prompt or model replay |
| Unknown external outcome | Retain UNKNOWN/reservation and original reconciliation/manual review requirements |
| Succeeded operation with Evidence but no Gate | Preserve original Evidence; explicit result/acceptance processing evaluates the original Gate idempotently |
| Cancelled, stale Context or changed generation | Do not continue; retain auditable original ownership and denial |

Model permit issuance for role Operations occurs in the same dispatch-begin transaction that advances PREPARED to DISPATCHING. The original authority validates the reservation/security/attribution, issues one immutable Permit and the existing write fence sees it before the transition commits. The Provider transport consumes it once. Therefore committed PREPARED role work has no orphan issued Permit to recycle; committed dispatch with a Permit is treated as possibly sent after a crash. No expired Permit reissue exception is introduced.

Agent PREPARED recovery may restore local ownership of the original Session only when no prompt was submitted: PREPARED/count0/startnull, no Agent event receipt, known open persistent Session/external identity, and advertised SUPPORTED session_resume. This restores the initial unsent control binding without changing the immutable dispatch identity. It is not resume of in-flight execution. Failure leaves Session UNKNOWN and creates no replacement Session or Operation. DISPATCHING/UNKNOWN never takes this path.

`resumePending()` scans durable ATOMIC_V1 request events and continues only provably unsent Operations. `HandoffWorker` uses the composition root's existing EventWorker and post-commit WakeSignal to run asynchronous recovery/delivery outside consumer transactions. Original Timer/Recovery discovers durable work; no LLM polling scheduler is added.

Independent process tests in `atomic-invocation-recovery.test.ts` cover rollback during preparation, committed PREPARED, immediately before DISPATCHING, remote acceptance before local ACK, after persisted terminal ACK and after Artifact Evidence before Gate. The first committed unsent windows resume the same Operation/Session; remote uncertainty remains UNKNOWN. These prove the tested protocol windows, not remote exactly-once execution or real DSH process recovery.


Result-after-operation recovery is also durable: atomic model transport writes ROLE_MODEL_RESPONSE before returning successful Provider facts/Usage. A process exit after Operation success but before the Invocation result receipt can therefore archive the missing receipt without any new Provider request or budget settlement. Agent completion is rebuilt from existing dispatch result only, without inferring Session closure or OS quiescence. Generic Agent Operation dispatch still verifies the Invocation/Operation-bound send authority inside the actual transport; an omitted or arbitrary no-op guard cannot reach the peer.
