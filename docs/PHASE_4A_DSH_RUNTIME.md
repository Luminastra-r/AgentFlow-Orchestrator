# Phase 4A — Real DSH Runtime Discovery & ACP Integration

Status: **PASS — real DSH protocol integration (no paid model call)**

This phase connects the existing AgentFlow ACP adapter to an actual DeepSeek
Harness installation. It does not add a second session runtime.

## 1. Installed runtime

| Item | Observed value |
| --- | --- |
| DSH package | `@deepseek-ai/dsh@0.2.2-rc.1` |
| Source commit (reference) | `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` (release 0.2.2-rc.1) |
| Installation | project-isolated `.test-data/phase4a/dsh-runtime` (`npm install`, 652 packages) |
| DSH home | project-isolated `.test-data/phase4a/dsh-home` (`DSH_HOME`) |
| CLI entry | `.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js` |
| Entry SHA-256 | `b6640801a5a65aae9f53ca21bcce3b2ea28bd9e9554c939c1ff7c4448d91fa18` |
| Node | `v24.22.1` |
| Profile | `acp` (auto-initialized from the shipped template) |
| ACP command | `node <entry> --profile acp` over NDJSON stdio |
| Permission mode used | `read-only` for preflight; write canary is gated separately |

No user-level DSH installation existed and no user DSH home, profile, firewall,
proxy or system permission was modified.

Important identity boundary: the ACP `initialize` response reports
`agentInfo.version = "0.0.1"` for both the test peer and the real server. The
real package version is proven out-of-band by `probeDshVersion`, which executes
the declared absolute entry with `--version` and requires an exact semver (and,
when supplied, `expectedVersion`). The host must also declare the transport as
`REAL_DSH`; the adapter never guesses a real runtime from the ACP handshake.

## 2. ACP capability matrix

Observed `initialize` response:

```json
{
  "protocolVersion": 1,
  "agentInfo": { "name": "deepseek-harness-acp", "version": "0.0.1" },
  "agentCapabilities": {
    "mcpCapabilities": { "http": true },
    "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
    "sessionCapabilities": { "close": {}, "list": {}, "resume": {} }
  },
  "authMethods": []
}
```

| Capability | Status | Runtime evidence |
| --- | --- | --- |
| session_creation | SUPPORTED | `session/new` returned a UUID and config options |
| session_resume | SUPPORTED | Handshake + observed `session/resume` after close |
| session_close | SUPPORTED | Handshake + observed successful close |
| task_submission | SUPPORTED (not yet prompted) | ACP method exists; live prompt not executed in this phase |
| event_streaming | SUPPORTED (not yet prompted) | `session/update` contract; live prompt not executed |
| task_status_query | PARTIAL | `session/list` enumerates inactive persisted sessions only |
| task_result_query | PARTIAL | Local correlated response only |
| task_cancellation | PARTIAL | `session/cancel` is a notification without ACK |
| model_selection | PARTIAL | Opaque per-session `set_config_option` |
| agent_preset_selection | UNSUPPORTED | ACP `session/new` has no preset composition |
| usage_reporting | UNSUPPORTED | `usage_update` is context occupancy, not billable usage |
| operation_reconciliation | PARTIAL | No independent remote task query after response loss |
| artifact_export | PARTIAL | Resource links/declared text artifact only |
| execution_log_export | PARTIAL | Received updates only |
| event_replay | UNSUPPORTED | `session/resume` does not replay history |
| idempotent_submission | UNSUPPORTED | Retained from the existing adapter contract |

Unsupported methods are not fabricated. The adapter never calls
`session/load`, forks, transcript replay or a provider billing API.

## 3. Session lifecycle observed through AgentFlow

Command:

```powershell
npm run dsh-preflight -- <runtime-config.json>
```

The preflight is cost-free: it never sends `session/prompt`.

Observed lifecycle:

| Step | Result |
| --- | --- |
| `initialize` | protocol 1, session list/resume/close advertised |
| `session/new` | external session UUID created; model option current value `["deepseek-official","deepseek-v4-flash"]` |
| local status | `OPEN` |
| `session/close` | confirmed |
| `session/resume` | same external session identity restored |
| `session/close` (resumed) | confirmed |
| `session/list` after close | session appears; probe source `REMOTE_QUERY`, status `CLOSED` |

The model option value is treated as an opaque string. AgentFlow only sends
values advertised by the live session catalog and verifies the applied value.

## 4. Transport and security

- Executable, entry and workspace are absolute and verified as regular files.
- `.cmd`/`.bat`/`.ps1` launchers are rejected before spawning.
- The child receives an OS allowlist plus explicit `DSH_HOME` and
  `DSH_PERMISSION_MODE`; credentials and unrelated host variables are not
  inherited. Environment names and values are validated before spawn.
- stdout is reserved for ACP NDJSON frames. Non-protocol bytes fail the peer.
- stderr is not forwarded to AgentFlow logs.
- Child exit is recorded as `{code, signal, reason}` and becomes
  `AGENT_DISCONNECTED` plus `AGENT_PROCESS_EXIT` evidence. A process exit is
  never treated as task success.
- `session/request_permission` is answered by a trusted policy; without a policy
  it stays `cancelled`. All other agent-initiated client methods remain
  protocol-level errors (`-32601`).

## 5. Runtime selection decision

Selected path:

```
AgentFlow Role Invocation / AgentOrchestrator
  -> existing DeepSeekHarnessAdapter
  -> existing StdioJsonRpcPeer
  -> real `dsh --profile acp`
```

The official SDK server was not implemented as a second runtime. ACP covers the
required session, prompt, update, cancel and close surface; the SDK would add a
duplicate session stack without adding a needed capability for this phase.

## 6. Evidence artifacts

Local, ignored artifacts produced during discovery:

- `.test-data/phase4a/runtime-config.json` — explicit runtime declaration.
- `.test-data/phase4a/preflight-final.json` — full capability/session result.
- `.test-data/phase4a/dsh-home/` — isolated DSH home and `acp` profile.
- `.test-data/phase4a/dsh-runtime/` — isolated package installation.

No secret, token or API key appears in these files.
