# ADR 0022 — DSH owns the provider call; AgentFlow governs admission and accounting

Date: 2026-11-08
Phase: 4B
Status: Accepted

## Context

The installed DSH 0.2.2-rc.1 ACP profile runs agent model calls through its own
`llm-deepseek` transport. ACP exposes semantic updates and context occupancy, but
not provider request ids or billable token usage. AgentFlow's existing
`ModelGateway` therefore cannot be the real provider exit for these calls. Any
claim that a DSH prompt passed through AgentFlow's gateway would be false.

At the same time, real prompts must remain inside an explicit budget, credential
and tool boundary, and the resulting evidence must remain attributable.

## Decision

1. **Do not build a second model gateway.** Real DSH prompts intentionally
   bypass `ModelGateway`; `DSH_PROVIDER_CALL_PATH` evidence records the bypass,
   the provider/model, the DSH retry owner and the unavailable provider request
   id.
2. **Gate before the prompt.** A separate `DshBillingAuthorization` must match
   the live authorization, project, opaque model value, credential route and
   admitted ACP model. The durable dispatch guard checks it inside the transaction
   that creates the live dispatch seat.
3. **Credential routes are explicit.** API-key admission uses a protected
   environment reference bound to the isolated DSH patch. Account admission
   requires an isolated account-state reference plus a human sign-in attestation
   and remains `ACCOUNT_ATTESTED_UNVERIFIED`.
4. **Model admission uses the live ACP catalog.** The built-in catalog and a
   profile/config value are not proof of server acceptance. The exact opaque
   value from `session/new` is required; `deepseek-v4-flash` is not assumed
   current, and Phase 4B selects `deepseek-flash`.
5. **Usage classes stay distinct.** ACP `usage_update` is context occupancy.
   Provider-reported usage is unavailable. DSH native session-log usage is
   `DSH_RECORDED`; pricing produces `ESTIMATED`; anything else remains `UNKNOWN`.
   No DSH-derived value is written as a SETTLED Ledger cost.
6. **Post-execution provider-step cap.** `max_provider_requests_per_prompt` is
   checked against the native log. Exceeding it blocks Task acceptance; it is not
   misrepresented as a pre-prompt enforcement guarantee.
7. **Permission policy remains fail-closed.** A missing tool observation means
   `reject_once`; only observed, bounded tools with exact approved paths/commands
   can be allowed.

## Consequences

- Real provider billing and Ledger reconciliation remain separate Phase 4C/4B
  follow-up work; the live canary must mark `REAL_BILLING_RECONCILIATION_PENDING`.
- The external account limit is the only credible pre-call financial bound when
  the provider bill is owned by DSH.
- If the native usage log is unreadable, the canary refuses acceptance rather
  than claiming cost control.
- Fake regression paths and the controlled Host Assembly gate remain unchanged
  and cannot be promoted into a real provider claim.
