# Egress Inventory

Scanner destinations retain URL origin, Provider association and source location. All observed sources are retained, including old/lower layer destinations; no unknown URL is automatically allowlisted. This can conservatively block an overridden old destination until native patch composition is implemented.

`EgressRule` defines ID, hostname, exact port/protocol, destination type, Provider ID, allowed components/roles/projects, verification status, ALLOW/DENY/REQUIRE_REVIEW, approved numeric resolutions and DNS expiry. Types: LOCAL_PROXY, MODEL_PROVIDER, AGENT_RUNTIME, TOOL_SERVICE, OTHER_SERVICE, UNKNOWN. DENY takes precedence in assessment; REQUIRE_REVIEW never grants permission.

A runtime Provider endpoint outside the exact Proxy origin is CRITICAL. Unknown destinations and role/project/component mismatches block enforcement. External HTTPS destinations require an unexpired approved address set; the service does not claim to resolve or pin the OS resolver itself. IPv4/IPv6, IP literals and exact ports remain distinct. Gateway paid Operations additionally require a verified MODEL_PROVIDER rule bound to their existing provider ID and Gateway component.

HTTP Provider transport retains its existing fixed upstream and redirect rejection. Preview plans require redirect denial, address pinning, DNS-change review and all-interface coverage. Hostname inventory alone cannot prove a process has no other sockets. No active DNS query, socket tracing, arbitrary URL fetch, system proxy inspection or actual OS enforcement is implemented here. Proxy hops, alternate interfaces and child-process sockets remain Phase 4 deployment tests.
