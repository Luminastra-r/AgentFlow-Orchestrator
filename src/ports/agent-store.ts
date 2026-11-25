import type { DatabaseSync } from 'node:sqlite';
import type { AgentEntities, AgentTable } from '../domain/agents/models.js';
import type { ExecutionTransaction } from './execution-store.js';
export interface AgentTransaction extends ExecutionTransaction {
    agentGet<K extends AgentTable>(table: K, id: string): AgentEntities[K];
    agentList<K extends AgentTable>(table: K): readonly AgentEntities[K][];
    agentInsert<K extends AgentTable>(table: K, value: AgentEntities[K]): void;
    agentReplace<K extends AgentTable>(table: K, value: AgentEntities[K], expectedVersion: number): void;
}
export interface AgentStore {
    atomic<T>(body: (tx: AgentTransaction) => T): T;
    /** Present when the store can prove which SQLite database backs Agent state. */
    databaseBinding?(): DatabaseSync;
}
