# Protocol compatibility

2026-11-03. Route A: configure a DSH `llm-pi-ai` provider route with `api: openai-completions`, explicit `baseURL: http://127.0.0.1:<port>/v1`, explicit models and `apiKeyEnv` referencing a gateway credential. Source schema: [fixed config](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/llm/llm-pi-ai/src/config.ts). No installed DSH profile was changed.

Use model compat `maxTokensField:max_tokens`, `supportsStore:false`, `supportsStrictMode:false`, `supportsUsageInStreaming:true`; reasoning controls remain disabled unless explicitly supported. DSH `profileOptions` already sets SDK maxRetries=0. SDK protocols cannot be inferred from model display names.

Test SDK is exactly @earendil-works/pi-ai 1.3.0, plus the official DSH patch with SHA-256 `4e1c90fd00aea42989664504668633033c1962e53c07860901edb4f72d843765`. `scripts/prepare-pi-sdk.mjs` verifies version, patch checksum and patch preimage; npm test applies it idempotently before compilation. `tests/fixtures/fake-dsh-runtime.ts` uses actual `api/openai-completions.streamSimple` and `utils/transcript.normalizeContext`, not a hand-written HTTP client. MCP SDK 1.32.2 is a development type dependency (the audited DSH lock used1.31.0; this auxiliary peer was raised to its compatible security-fix release), not an installed Harness application.

Native Messages has not been reimplemented: `/messages` receives an explicit 404. No speculative conversion of DeepSeek thinking/tool-change/file blocks to Chat. Route A is a supported source configuration and SDK protocol test; it is not a full Harness application execution test. External subprocess adapters and unknown plugins remain outside the proven scope.

The upstream SDK patch is retained verbatim under tests/fixtures/vendor, originating from the DSH repository under its MIT license. No application/source code was vendored for execution, and no DSH application dependency was installed.
