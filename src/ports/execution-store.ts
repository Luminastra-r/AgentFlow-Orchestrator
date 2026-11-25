import type { SecurityPermitAuthority } from '../application/security/permits.js';
import type { ExecutionEntities, ExecutionTable } from '../domain/execution/models.js';
import type { Repositories, UnitOfWork } from './unit-of-work.js';
export interface ExecutionTransaction {
    readonly repositories: Repositories;
    readonly application: UnitOfWork;
    get<K extends ExecutionTable>(table: K, id: string): ExecutionEntities[K];
    list<K extends ExecutionTable>(table: K): readonly ExecutionEntities[K][];
    insert<K extends ExecutionTable>(table: K, entity: ExecutionEntities[K]): void;
    replace<K extends ExecutionTable>(table: K, entity: ExecutionEntities[K], expectedVersion: number): void;
}
export interface ExecutionStore {
  databaseBinding?():unknown;
    readonly permits?:SecurityPermitAuthority;
    atomic<T>(body: (tx: ExecutionTransaction) => T): T;
}
export interface EvidenceFiles {
    put(id: string, content: Uint8Array): {
        storageUri: string;
        contentHash: string;
        fileSize: number;
    };
    read(id: string): Uint8Array;
    hash(content: Uint8Array): string;
}
