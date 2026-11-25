# Context Architecture

ContextSourceService uses the existing ExecutionKernel/ExecutionStore and EvidenceService. Four context layers are PROJECT, PLAN, EXECUTION and EVIDENCE. Only context_source_references are added as immutable metadata/provenance references; existing projects, immutable PlanVersion snapshots, Task/Attempt, Operation, Incident, Event and Evidence remain the original fact sources. Context packages are immutable selections, not a second project database.

Existing-record references contain table/id plus exact project/plan/task/attempt/generation ownership. Their body is loaded from existing repositories at resolve time and hashed after redaction. AUTHORED records store bounded JSON only for material without an existing application record, such as original user requirements, approved architecture, explicit security constraints, external documents and agent summaries. Existing-record authored_content must be null; callers cannot replace a real record with invented text.

The source service does not make role permission decisions. ContextAssembler combines its provenance/freshness results with RolePermissionService and role-specific mandatory content. Missing or stale mandatory information produces CONTEXT_INCOMPLETE. Context assembly does not call a model, open an Agent Session, or mutate a Plan.

Source metadata listing does not load Evidence blobs. Resolution loads only selected records, verifies current scope and body hash, and returns a DATA_ONLY content envelope. Packages preserve original references for audit and explicit retrieval. No vector store, embeddings, RAG, project-wide file scan or repeated full-history prompt is introduced.
