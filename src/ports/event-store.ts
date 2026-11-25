import type { DomainEvent } from '../domain/models.js';
import type { Attempt, ConsumerRecord, Delivery, External, Inbox, JobKind, Replay, Timer, WorkerRecord } from '../domain/event/engine.js';
import type { Repositories, UnitOfWork } from './unit-of-work.js';

export interface EngineTransaction {
  assertRuntimeWorker?(healthOnly:boolean,engine:object):void;
  readonly application: UnitOfWork;
  readonly repositories: Repositories;
  event(id: string): DomainEvent;
  eventPage(afterRow: number, limit: number): readonly { row: number; event: DomainEvent }[];
  missingDeliveries(consumerId: string, types: readonly string[]): readonly DomainEvent[];
  consumers(): readonly ConsumerRecord[];
  putConsumer(record: ConsumerRecord): void;
  delivery(id: string): Delivery;
  deliveries(): readonly Delivery[];
  putDelivery(record: Delivery): void;
  nextDelivery(consumerIds: readonly string[], now: string): Delivery | undefined;
  timers(): readonly Timer[];
  timer(id: string): Timer;
  putTimer(record: Timer): void;
  nextTimer(now: string): Timer | undefined;
  nextWake(consumerIds: readonly string[]): string | null;
  attempts(kind: JobKind, jobId: string): readonly Attempt[];
  putAttempt(record: Attempt): void;
  inbox(eventId: string, consumerId: string): Inbox | undefined;
  putInbox(record: Inbox): void;
  inboxes(): readonly Inbox[];
  putReplay(record: Replay): void;
  replays(): readonly Replay[];
  external(producer: string, messageId: string): External | undefined;
  putExternal(record: External): void;
  workers(): readonly WorkerRecord[];
  putWorker(record: WorkerRecord): void;
}
export interface EventStore {
  databaseBinding?():unknown; atomic<T>(body: (tx: EngineTransaction) => T): T }
export interface WakeSignal { subscribe(listener: () => void): () => void; notify(): void }
