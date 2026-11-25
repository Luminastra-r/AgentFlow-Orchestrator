# Fake DSH SDK runtime tests

`npm test` verifies/applies the exact DSH pi-ai1.3.0 patch, builds, then runs all original and new tests. It writes `.test-data/latest-tests.tap` as well as console output. `npm run build` and `npm run typecheck` remain separate checks. Node24, TypeScript5.9.3 and Zod4.6.7 are the current core toolchain (Zod was raised from4.1.12 for a confirmed security advisory); SDK dependencies are development-only, installed with scripts disabled.

`tests/fixtures/fake-dsh-runtime.ts` runs real SDK streamSimple/normalizeContext through the real Loopback proxy → ModelGateway → HttpModelProvider → Fake upstream server → Evidence → original Ledger. No direct ledger injection is used to pretend model requests occurred. Fake Gateway tokens and Fake upstream keys are separate, no real environment key is read.

Tests include SDK text, final Usage, function tool arguments/result replay, MIME image input, per-role credentials,17-call Project A accounting, background/title/subagent/resume/summary scenarios, parallel roles, proxy absence, upstream error/disconnect/missing Usage. Runtime scheduling is simulated; it is not execution of the full Harness agent/retry/compaction plugin. SDK retries are explicitly0, as in the audited DSH adapter; explicit retry requests are independent POSTs and Operations.

Lifecycle tests include live observations, stale callback rejection, process exit after ACK/RUNNING/Usage, original DISPATCHING/after-response crashes, reservation retention, no blind replay, trusted manual Usage, matching duplicates/conflicts, corrections/CAS/replay/append-only guards and v5→v6 migration preservation. Existing multi-process reservation and settlement tests are retained.

Restricted shell runs can reject junction creation or loopback sockets. Such failures are infrastructure failures, not skipped tests or product PASS. Initial automatic review attempts also timed out; successful later authorized runs must be identified separately. Fake SDK validation is not real DSH execution, OS egress verification or provider billing verification.

Revalidation adds seven regression tests: non-streaming reasoning roundtrip, explicit rejection of Chat reasoning on Responses, Chat/Responses HTTP request-ID preservation, duplicate preflight references/digests, proxy shared-token rejection, and acknowledged request-ID retention after disconnect. The reasoning roundtrip is an HTTP protocol regression in addition to the existing real patched SDK suite; it is not described as a new SDK execution test.
