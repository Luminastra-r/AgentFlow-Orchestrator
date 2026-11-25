# Application preflight and future egress control

Read-only command: `npm run dsh-metering -- preflight <deployment-manifest.json>`. It reads an explicitly supplied inventory, never discovers/changes a real user DSH config. Strict schemas reject inline keys, auth headers, unknown fields, missing paths, unknown/external backends, direct provider endpoints, unmapped project/role, expired/revoked credentials and nonzero SDK retry settings. All configured provider endpoints must match the declared 127.0.0.1 proxy. The manifest's maxRetries field records the audited SDK policy; it is not a field to inject blindly into native PiAiProviderProfile.

Preflight PASS means **the supplied application manifest passed**. It does not prove the manifest contains every installed plugin or that credentials/environment are unchanged at launch. Current implementation does not parse every native Cordis configuration layer, plugin registry, child environment or live process. Unknown declarations fail closed, but undeclared direct sockets require OS enforcement. For this reason complete DSH coverage remains PARTIAL.

Existing proxy auth, expiry/revocation, whitelist, token caps, request/body/concurrency/deadline limits, fixed upstream and redirect:error remain. Image support is explicit per profile/provider. Original payloads and secrets do not enter ledger or logs. Provider errors are fixed categories. Credentials bind identity, never the request model field or caller-supplied role. Optional session binding must be minted explicitly; absent identity remains unknown.

Future Windows deployment acceptance, not executed here:

1. Run DSH and subprocesses under a restricted identity with access only to the local proxy/approved IPC and required tools.
2. Permit Gateway to reach only approved provider HTTPS endpoints, separately from DSH identity.
3. Verify direct provider connections, alternate ports, redirects, child processes and environment overrides are blocked.
4. Stop the proxy and prove all DSH model paths fail closed; inspect network events for independent sockets.
5. Verify every helper/compaction/subagent uses the approved route/credential, and revoke old Attempt credentials.

No Windows Firewall, OS policy, real DSH configuration or real credentials were modified. Loopback is not a sandbox. Live npm audit identified high-severity advisories in the existing Zod4.1.12 production dependency and MCP SDK1.31.0 development type peer. Both were upgraded to compatible fixes: Zod4.6.7 and MCP SDK1.32.2. The pi-ai1.3.0 protocol implementation and exact DSH patch remain pinned. No force upgrade was used. The source lock's MCP peer version differs from the test type peer; no MCP server/client transport is executed by these Chat tests. See [Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and [upstream MCP advisory](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-22jm-h49p-29qw). The final online npm audit reported zero known vulnerabilities; that does not establish OS isolation or absence of unknown vulnerabilities.

Credential references and SHA-256 digests must be unique in the supplied preflight inventory. Shared digests across roles are ambiguous and rejected; the proxy constructor independently refuses duplicate digests before listening. These checks prevent first-match credential lookup from silently attributing a shared token to the wrong role.
