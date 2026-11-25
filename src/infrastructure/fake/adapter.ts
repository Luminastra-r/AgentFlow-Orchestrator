import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ensure } from '../../domain/errors.js';
import { runtime } from '../runtime.js';
import { UsageSchema, type Usage } from '../../domain/execution/models.js';
import type { OperationAdapter, OperationRequest, OperationResponse, QueryResponse } from '../../ports/operation-adapter.js';
export type FakeScenario = 'NORMAL' | 'FAILED' | 'NOT_SENT' | 'ACCEPTED_RESPONSE_LOST' | 'STILL_UNKNOWN' | 'COST_UNKNOWN' | 'CRASH_AFTER_ACCEPT' | 'HANDOFF_MISMATCH';
const Stored = z.strictObject({ id: z.string(), key: z.string(), fingerprint: z.string(), status: z.enum(['SUCCEEDED', 'FAILED', 'RUNNING']), usage: UsageSchema.nullable() });
export class FakeOperationAdapter implements OperationAdapter {
    readonly id = 'fake-operation-adapter';
    readonly provider: string;
    readonly capabilities: {
        idempotentSubmit: boolean;
        query: boolean;
    };
    scenario: FakeScenario = 'NORMAL';
    usage: Usage = { inputTokens: 100, outputTokens: 20, cachedTokens: 10 };
    onAccepted: (() => void) | undefined;
    private readonly db: DatabaseSync;
    constructor(path: string, options: {
        provider?: string;
        idempotentSubmit?: boolean;
        query?: boolean;
    } = {}) {
        this.provider = options.provider ?? 'fake-provider';
        this.capabilities = { idempotentSubmit: options.idempotentSubmit ?? true, query: options.query ?? true };
        this.db = new DatabaseSync(path);
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,key TEXT NOT NULL,fingerprint TEXT NOT NULL,data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS calls_key ON calls(key)');
    }
    submit(request: OperationRequest): OperationResponse {
        ensure(runtime.hash(request.payload) === request.requestFingerprint, 'FAKE_FINGERPRINT_MISMATCH', 'Fake handoff fingerprint mismatch');
        if (this.scenario === 'HANDOFF_MISMATCH')
            throw new Error('handoff schema v2 incompatible with worker v3; fingerprint mismatch');
        if (this.scenario === 'NOT_SENT')
            throw new Error('Request failed before provider accepted it');
        const prior = this.db.prepare('SELECT data FROM calls WHERE key=? ORDER BY rowid LIMIT 1').get(request.idempotencyKey);
        let call: z.infer<typeof Stored>;
        if (prior && this.capabilities.idempotentSubmit) {
            ensure(typeof prior.data === 'string', 'FAKE_CORRUPT', 'Invalid fake provider record');
            call = Stored.parse(JSON.parse(prior.data) as unknown);
            ensure(call.fingerprint === request.requestFingerprint, 'FAKE_IDEMPOTENCY_CONFLICT', 'Provider rejected changed request');
        }
        else {
            call = { id: runtime.id(), key: request.idempotencyKey, fingerprint: request.requestFingerprint, status: this.scenario === 'FAILED' ? 'FAILED' : this.scenario === 'STILL_UNKNOWN' ? 'RUNNING' : 'SUCCEEDED', usage: this.scenario === 'COST_UNKNOWN' ? null : this.usage };
            this.db.prepare('INSERT INTO calls VALUES (?,?,?,?)').run(call.id, call.key, call.fingerprint, JSON.stringify(call));
        }
        this.onAccepted?.();
        if (this.scenario === 'ACCEPTED_RESPONSE_LOST' || this.scenario === 'CRASH_AFTER_ACCEPT')
            throw new Error('Provider accepted request; response lost');
        return { status: call.status, externalOperationId: call.id, usage: call.usage, detail: `Simulated ${this.scenario}; not a real provider measurement` };
    }
    query(request: Omit<OperationRequest, 'payload'> & {
        externalOperationId: string | null;
    }): QueryResponse {
        if (!this.capabilities.query)
            return { outcome: 'MANUAL_REVIEW_REQUIRED', externalOperationId: null, usage: null, detail: 'Fake provider cannot query' };
        const matches = this.db.prepare('SELECT data FROM calls WHERE key=? ORDER BY rowid').all(request.idempotencyKey);
        if (!this.capabilities.idempotentSubmit && matches.length > 1 && !request.externalOperationId)
            return { outcome: 'STILL_UNKNOWN', externalOperationId: null, usage: null, detail: 'Multiple non-idempotent submissions cannot be unambiguously billed by key alone' };
        const row = request.externalOperationId ? matches.find(r => typeof r.data === 'string' && Stored.parse(JSON.parse(r.data) as unknown).id === request.externalOperationId) : matches[0];
        if (!row)
            return { outcome: 'CONFIRMED_NOT_SENT', externalOperationId: null, usage: null, detail: 'Independent fake provider ledger confirms no accepted request' };
        ensure(typeof row.data === 'string', 'FAKE_CORRUPT', 'Invalid provider record');
        const call = Stored.parse(JSON.parse(row.data) as unknown);
        ensure(call.fingerprint === request.requestFingerprint, 'FAKE_FINGERPRINT_MISMATCH', 'Query fingerprint mismatch');
        return { outcome: call.status === 'SUCCEEDED' ? 'CONFIRMED_SUCCEEDED' : call.status === 'FAILED' ? 'CONFIRMED_FAILED' : 'STILL_UNKNOWN', externalOperationId: call.id, usage: call.usage, detail: 'Confirmed using independent SQLite fake-provider ledger' };
    }
    cancel(attemptId: string) { return { isolated: true, detail: `Fake session ${attemptId} isolated; accepted provider calls retain independent status` }; }
    calls(): number { const n = this.db.prepare('SELECT count(*) n FROM calls').get()?.n; ensure(typeof n === 'number', 'FAKE_CORRUPT', 'Count unavailable'); return n; }
    publishUsage(key: string, usage: Usage): void { const parsed = UsageSchema.parse(usage), rows = this.db.prepare('SELECT id,data FROM calls WHERE key=?').all(key); for (const row of rows) {
        ensure(typeof row.data === 'string' && typeof row.id === 'string', 'FAKE_CORRUPT', 'Invalid fake record');
        const c = Stored.parse(JSON.parse(row.data) as unknown);
        this.db.prepare('UPDATE calls SET data=? WHERE id=?').run(JSON.stringify({ ...c, usage: parsed }), row.id);
    } }
    close(): void { this.db.close(); }
}
