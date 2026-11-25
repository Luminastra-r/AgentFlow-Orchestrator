import { z } from 'zod';
import { Id, Key, Text, Utc } from '../../domain/models.js';
import { EvidenceSchema, type ExecutionEvidence, type EvidenceSource } from '../../domain/execution/models.js';
import { ensure } from '../../domain/errors.js';
import type { EvidenceFiles, ExecutionTransaction } from '../../ports/execution-store.js';
import type { ExecutionKernel } from './kernel.js';
export interface EvidenceInput {
    attemptId?: string | undefined;
    /** Required only for project-scoped planning evidence that has no Attempt. */
    projectId?: string | undefined;
    operationId: string | null;
    evidenceType: string;
    content: unknown;
    mediaType?: string | undefined;
    expiresAt?: string | null | undefined;
}
export interface EvidenceRecorder {
    record(input: EvidenceInput, key: string): ExecutionEvidence;
}
function redact(value: z.core.util.JSONType, allowRaw: boolean): z.core.util.JSONType {
    if (typeof value === 'string')
        return value.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]').replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]').replace(/((?:authorization|(?:x[-_])?api[-_]?key|password|client[-_]?secret)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi,'$1[REDACTED]');
    if (Array.isArray(value))
        return value.map(v => redact(v, allowRaw));
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /^(authorization|(?:x[-_])?api[-_]?key|password|secret|credentials?|(?:access|refresh|auth)[-_]?token|client[-_]?secret|private[-_]?key)$/i.test(k) ? '[REDACTED]' : (!allowRaw && /^(prompt|rawRequest|rawResponse|messages|rawInput)$/i.test(k)) ? '[OMITTED]' : redact(v, allowRaw)]));
    return value;
}
export function redactEvidenceData(value:unknown,allowRaw=false){return redact(z.json().parse(value),allowRaw);}
export class EvidenceService {
    constructor(readonly kernel: ExecutionKernel, readonly files: EvidenceFiles, readonly allowRawModelPayload = false) { }
    recorder(source: EvidenceSource, issuer: string): EvidenceRecorder {
        // Created only by the trusted composition root; adapters receive a scoped
        // recorder, never an unvalidated source/issuer field in their message.
        const authority = z.enum(['AGENT_SELF_REPORT', 'RUNTIME_OBSERVATION', 'PROVIDER_CONFIRMATION', 'SYSTEM_VERIFICATION', 'HUMAN_CONFIRMATION']).parse(source);
        Text.parse(issuer);
        return { record: (input, key) => this.record(authority, issuer, input, key) };
    }
    private record(source: EvidenceSource, issuer: string, input: EvidenceInput, key: string): ExecutionEvidence {
        const parsed = z.strictObject({ attemptId: Id.optional(), projectId: Id.optional(), operationId: Id.nullable(), evidenceType: Key, content: z.json(), mediaType: Text.optional(), expiresAt: Utc.nullable().optional() })
            .refine(value => (value.attemptId === undefined) !== (value.projectId === undefined), { message: 'Evidence must name exactly one scope' }).parse(input);
        const content = redact(parsed.content, this.allowRawModelPayload), bytes = Buffer.from(JSON.stringify(content));
        // File is fsynced before metadata commit. A crash can leave an orphan file,
        // never an accepted database reference to an unwritten file.
        return this.kernel.command('evidence', key, { source, issuer, ...parsed, content }, EvidenceSchema, tx => {
            const id = this.kernel.runtime.id(), stored = this.files.put(id, bytes), attemptId = parsed.attemptId;
            if (attemptId !== undefined) {
                const attempt = tx.get('task_attempts', attemptId);
                if (parsed.operationId)
                    ensure(tx.get('external_operations', parsed.operationId).attemptId === attempt.id, 'WRONG_OPERATION', 'Operation belongs to another Attempt');
                const evidence = EvidenceSchema.parse({ ...this.kernel.meta(), id, projectId: attempt.projectId, planVersionId: attempt.planVersionId, taskId: attempt.taskId, attemptId: attempt.id, operationId: parsed.operationId,
                    evidenceType: parsed.evidenceType, evidenceSource: source, issuer, verificationStatus: 'UNVERIFIED', ...stored, mediaType: parsed.mediaType ?? 'application/json', verifiedAt: null, expiresAt: parsed.expiresAt ?? null });
                tx.insert('evidence_records', evidence);
                this.kernel.emit(tx, attempt, 'evidence.registered', id, 'evidence', 'UNVERIFIED', parsed.evidenceType);
                return evidence;
            }
            // Project-scoped evidence belongs to planning work that has no Task or
            // Attempt. It is written to the same table and never fabricates one.
            const projectId = parsed.projectId!;
            tx.repositories.projects.get(projectId);
            if (parsed.operationId) {
                const operation = tx.get('external_operations', parsed.operationId);
                ensure(operation.projectId === projectId && operation.attemptId === undefined, 'WRONG_OPERATION', 'Project evidence must reference a project-scoped operation');
            }
            const evidence = EvidenceSchema.parse({ ...this.kernel.meta(), id, projectId, operationId: parsed.operationId,
                evidenceType: parsed.evidenceType, evidenceSource: source, issuer, verificationStatus: 'UNVERIFIED', ...stored, mediaType: parsed.mediaType ?? 'application/json', verifiedAt: null, expiresAt: parsed.expiresAt ?? null });
            tx.insert('evidence_records', evidence);
            this.kernel.emitProject(tx, projectId, 'evidence.registered', id, 'evidence', 'UNVERIFIED', parsed.evidenceType);
            return evidence;
        });
    }
    inspect(e: ExecutionEvidence): {
        valid: boolean;
        reason: string;
        content: unknown;
    } {
        try {
            ensure(e.verificationStatus !== 'REVOKED', 'EVIDENCE_REVOKED', 'Evidence revoked');
            ensure(!e.expiresAt || e.expiresAt > this.kernel.runtime.now(), 'EVIDENCE_EXPIRED', 'Evidence expired');
            ensure(e.storageUri === `${e.id}.blob`, 'UNSAFE_PATH', 'Invalid evidence URI');
            const bytes = this.files.read(e.id);
            ensure(bytes.byteLength === e.fileSize, 'SIZE_MISMATCH', 'Evidence size changed');
            ensure(this.files.hash(bytes) === e.contentHash, 'HASH_MISMATCH', 'Evidence hash changed');
            return { valid: true, reason: 'Integrity verified; provenance must be checked separately', content: JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown };
        }
        catch (error) {
            return { valid: false, reason: error instanceof Error ? error.message : 'Evidence verification failed', content: null };
        }
    }
    verify(id: string): {
        evidence: ExecutionEvidence;
        valid: boolean;
        reason: string;
    } {
        Id.parse(id);
        return this.kernel.store.atomic(tx => {
            const e = tx.get('evidence_records', id), result = this.inspect(e);
            this.assertOwnership(tx, e);
            const next = { ...e, rowVersion: e.rowVersion + 1, updatedAt: this.kernel.runtime.now(), verificationStatus: e.verificationStatus === 'REVOKED' ? 'REVOKED' as const : result.valid ? 'VERIFIED' as const : 'FAILED' as const, verifiedAt: this.kernel.runtime.now() };
            tx.replace('evidence_records', next, e.rowVersion);
            return { evidence: next, valid: result.valid, reason: result.reason };
        });
    }
    assertOwnership(tx: ExecutionTransaction, e: ExecutionEvidence): void {
        if (e.attemptId === undefined) {
            ensure(e.taskId === undefined && e.planVersionId === undefined, 'WRONG_EVIDENCE_OWNER', 'Project evidence must not carry task fields');
            tx.repositories.projects.get(e.projectId);
            if (e.operationId)
                ensure((() => { const operation = tx.get('external_operations', e.operationId!); return operation.projectId === e.projectId && operation.attemptId === undefined; })(), 'WRONG_EVIDENCE_OWNER', 'Operation scope mismatch');
            return;
        }
        const attempt = tx.get('task_attempts', e.attemptId);
        ensure(attempt.taskId === e.taskId && attempt.projectId === e.projectId && attempt.planVersionId === e.planVersionId, 'WRONG_EVIDENCE_OWNER', 'Evidence scope mismatch');
        if (e.operationId)
            ensure(tx.get('external_operations', e.operationId).attemptId === attempt.id, 'WRONG_EVIDENCE_OWNER', 'Operation scope mismatch');
    }
    revoke(id: string): ExecutionEvidence { return this.kernel.store.atomic(tx => { const e = tx.get('evidence_records', Id.parse(id)), next = { ...e, rowVersion: e.rowVersion + 1, updatedAt: this.kernel.runtime.now(), verificationStatus: 'REVOKED' as const }; tx.replace('evidence_records', next, e.rowVersion); return next; }); }
}
