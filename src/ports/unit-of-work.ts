import type { Acceptance, DomainEvent, Milestone, Plan, PlanVersion, Project, Run, Task, TaskTransition } from '../domain/models.js';

export interface Repository<T extends { readonly id: string }> {
  get(id: string): T;
  list(): readonly T[];
  insert(entity: T): void;
  replace(entity: T, expectedRowVersion: number): void;
}
export interface Receipt { readonly key: string; readonly fingerprint: string; readonly result: unknown }
export interface Repositories {
  readonly projects: Repository<Project>;
  readonly runs: Repository<Run>;
  readonly plans: Repository<Plan>;
  readonly versions: Repository<PlanVersion>;
  readonly tasks: Repository<Task>;
  readonly milestones: Repository<Milestone>;
  readonly transitions: Pick<Repository<TaskTransition>, 'insert' | 'list'>;
  readonly acceptances: Pick<Repository<Acceptance>, 'insert' | 'get'>;
  readonly events: {
    append(event: DomainEvent): void;
    list(aggregateId?: string): readonly DomainEvent[];
    nextSequence(aggregateId: string): number;
  };
  readonly receipts: { get(key: string): Receipt | undefined; insert(receipt: Receipt): void };
  replaceDependencies(version: PlanVersion): void;
}
export interface UnitOfWork {
  databaseBinding?():unknown;
  transaction<T>(body: (repositories: Repositories) => T): T;
}
export interface Runtime {
  id(): string;
  now(): string;
  hash(value: unknown): string;
}
