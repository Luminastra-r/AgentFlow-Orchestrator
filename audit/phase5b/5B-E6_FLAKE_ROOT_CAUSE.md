# Phase 5B — E6 Test Flake Root Cause and Result

## Root cause (confirmed)

Windows dynamic TCP port range on the audit host:

```
Start Port      : 1024
Number of Ports : 13977
```

The WHATWG fetch / undici bad-port list includes ports inside 1024–15000
(for example 6000, 6665–6669, 10080). `server.listen(0)` could therefore
receive a port that a `fetch` client refuses before sending.

Observed failure modes before the fix:

- `model-gateway`: `fetch failed: bad port` in the proxy test.
- `model-gateway`: `calls=0` with a correctly retained UNKNOWN liability when
  the test server landed on a blocked port.
- `http-503` occasionally classified as `TRANSPORT_UNKNOWN` because the local
  response was never delivered.
- the historical egress 502 class is consistent with the same local-host
  blocked-port mechanism; this was the previously undisclosed
  `FLAKE_ROOT_CAUSE_UNCONFIRMED`.

## Fix

- Added `src/infrastructure/adapters/safe-listen.ts`.
- `ModelMeteringProxy.listen()` and `ProviderEgressGateway.start()` now use
  `listenOnSafePort` and never expose a local gateway on a fetch-blocked port.
- The affected test servers (model gateway, egress upstream, autonomy fixture)
  use the same helper.
- The model-gateway non-timeout modes no longer use a 1s request timeout; the
  explicit `timeout` mode still sets a 20ms request timeout and keeps the
  original UNKNOWN/no-resend assertions.

## Result

Ten consecutive rounds of:

```
node --test --test-concurrency=3 \
  dist/tests/integration/egress-gateway.test.js \
  dist/tests/integration/model-gateway.test.js \
  dist/tests/integration/phase3b2a-continuation.test.js
```

| Round | Result | Duration |
|---|---|---|
| 1–10 | 92/92 PASS each | 12–13s each |

No retry of a failed business assertion was introduced.
