import { checkSecurityWrite } from '../../../application/security/runtime-security.js';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { agentSchemas, type AgentEntities, type AgentTable } from '../../../domain/agents/models.js';
import { canonical } from '../../../domain/serialization.js';
import { ensure } from '../../../domain/errors.js';
import type { AgentStore, AgentTransaction } from '../../../ports/agent-store.js';
import { SqliteExecutionStore } from './execution-store.js';
export class SqliteAgentStore implements AgentStore {
  databaseBinding(){return this.db;}
    constructor(private readonly db: DatabaseSync) { }
    atomic<T>(body: (tx: AgentTransaction) => T): T {
        return new SqliteExecutionStore(this.db).atomic(execution => {
            let active = true;
            const check = () => ensure(active, 'TRANSACTION_CLOSED', 'Agent repository escaped transaction');
            const schemas: {
                [K in AgentTable]: z.ZodType<AgentEntities[K]>;
            } = agentSchemas;
            const parse = <K extends AgentTable>(table: K, row: Record<string, unknown> | undefined): AgentEntities[K] => { check(); ensure(row && typeof row.data === 'string', 'NOT_FOUND', 'Agent record missing'); return schemas[table].parse(JSON.parse(row.data) as unknown); };
            const tx: AgentTransaction = { ...execution,
                agentGet: (table, id) => { check(); return parse(table, this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id)); },
                agentList: table => { check(); return this.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(r => parse(table, r)); },
                agentInsert: (table, value) => { check(); const v = schemas[table].parse(value); checkSecurityWrite(this.db,table,v); this.db.prepare(`INSERT INTO ${table} VALUES(?,?)`).run(v.id, canonical(v)); },
                agentReplace: (table, value, expected) => { check(); const v = schemas[table].parse(value); checkSecurityWrite(this.db,table,v); ensure(v.rowVersion === expected + 1, 'INVALID_VERSION', 'Agent row version must advance'); ensure(this.db.prepare(`UPDATE ${table} SET data=? WHERE id=? AND json_extract(data,'$.rowVersion')=?`).run(canonical(v), v.id, expected).changes === 1, 'CONFLICT', 'Agent row changed'); }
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
