import { SqliteSecurityPermitAuthority } from '../../../application/security/permits.js';
import { checkSecurityWrite } from '../../../application/security/runtime-security.js';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { entitySchemas, type ExecutionEntities, type ExecutionTable } from '../../../domain/execution/models.js';
import { ensure } from '../../../domain/errors.js';
import { canonical } from '../../../domain/serialization.js';
import type { ExecutionStore, ExecutionTransaction } from '../../../ports/execution-store.js';
import { SqliteUnitOfWork } from './unit-of-work.js';
export class SqliteExecutionStore implements ExecutionStore {
  databaseBinding(){return this.db;}
    readonly permits:SqliteSecurityPermitAuthority;
    constructor(private readonly db: DatabaseSync) { this.permits=new SqliteSecurityPermitAuthority(db); }
    atomic<T>(body: (tx: ExecutionTransaction) => T): T {
        return new SqliteUnitOfWork(this.db).transaction(repositories => {
            let active = true;
            const check = (): void => ensure(active, 'TRANSACTION_CLOSED', 'Execution repository escaped transaction');
            const schemas: {
                [K in ExecutionTable]: z.ZodType<ExecutionEntities[K]>;
            } = entitySchemas;
            const schema = <K extends ExecutionTable>(table: K): z.ZodType<ExecutionEntities[K]> => schemas[table];
            const parse = <K extends ExecutionTable>(table: K, row: Record<string, unknown> | undefined): ExecutionEntities[K] => { check(); ensure(row && typeof row.data === 'string', 'NOT_FOUND', `${table} record missing`); return schema(table).parse(JSON.parse(row.data) as unknown); };
            const tx: ExecutionTransaction = { repositories, application: { transaction: fn => { check(); return fn(repositories); } },
                get: (table, id) => { check(); return parse(table, this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id)); },
                list: table => { check(); return this.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(r => parse(table, r)); },
                insert: (table, entity) => { check(); const value = schema(table).parse(entity); checkSecurityWrite(this.db,table,value); this.db.prepare(`INSERT INTO ${table}(id,data) VALUES (?,?)`).run(value.id, canonical(value)); },
                replace: (table, entity, expected) => {
                    check();
                    const value = schema(table).parse(entity); checkSecurityWrite(this.db,table,value);
                    ensure(value.rowVersion === expected + 1, 'INVALID_VERSION', 'Version must increment');
                    ensure(this.db.prepare(`UPDATE ${table} SET data=? WHERE id=? AND json_extract(data,'$.rowVersion')=?`).run(canonical(value), value.id, expected).changes === 1, 'CONFLICT', 'Execution row changed');
                },
            };
            try {
                return body(tx);
            }
            finally {
                active = false;
            }
        });
    }
}
