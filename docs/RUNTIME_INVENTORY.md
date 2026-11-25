# Runtime Inventory

Phase 03A-0 delivers a conservative, scoped scanner, not an exhaustive DSH runtime inventory.

`RuntimeInventoryScanner` is constructed by a trusted host with explicitly authorized roots. `scan(project, profile, sources, environment)` recursively reads only those roots; includes never grant new read authority. No configuration is imported or executed. JSON uses strict syntax, JSONC permits comments/trailing commas, YAML uses a data-only parser with bounded aliases and rejects unknown/custom tags and duplicate keys. TOML and .env files are fingerprinted but marked unsupported. No process.env, user home, system configuration, cookies or credential store is automatically read.

Limits: 512 config files, 4096 directory entries, 20 directory levels, 1 MiB per file, 8 MiB total, 40 data levels. Links and junctions are refused. Raw bytes exist transiently for parsing and SHA-256; raw files and secret values are never persisted or uploaded. Header values and arbitrary strings are omitted; endpoints retain origin only, command arguments are omitted, key values are redacted. This intentionally sacrifices some diagnostic detail. Raw hashes are integrity evidence, not proof of source trust.

Each leaf discovery retains source layer, absolute file path, field path, raw hash, redacted value and discovery time. Snapshot stores authorized source roots, file hashes, components, destinations and unresolved issues. A changed fingerprint creates an immutable snapshot; unchanged scans return the old snapshot. The source roots remain an authorization capability owned by the host.

## Fixed-source findings

Audited commit: `ce7073d51254c26cd63b22a60835b8f948deb447`. [profile-boot.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/apps/cli/src/profile-boot.ts) and [dump-config.ts](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/apps/cli/src/dump-config.ts) establish bundle order → profile patch → home patch → argv overlays → telemetry. Home outranks profile. No generic system/user/project/Agent/plugin priority can be inferred. Unconfirmed layer names generate a finding.

The native root is an empty Cordis entry list. Bundle and user configuration use patch operations, not plain object deep merge. This release retains observations in source order; it DOES NOT implement the Cordis patch algorithm or label an arbitrary last value as effective native configuration. Native patch arrays, includes, dynamic values, fallback and unbounded retry create findings and cannot silently pass ENFORCE. Source-only copies are retained in `.test-data/phase03a/`; no DSH code was executed.

Missing work: full package/bundle resolution, patch semantics, telemetry and launch environment layering, native plugin schemas, version/executable hash verification, OS process/socket observation. All snapshots say `SCOPED_ONLY`; real deployment completeness remains PARTIAL.
