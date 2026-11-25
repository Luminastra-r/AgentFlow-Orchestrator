import { ConsumerSpecSchema, consumerId, defaultRetry, type ConsumerResult, type ConsumerSpec } from '../../domain/event/engine.js';
import type { DomainEvent } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { Core } from '../core.js';
import type { UnitOfWork } from '../../ports/unit-of-work.js';

export interface ConsumerContext {
  readonly core: Core;
  /** The transaction the delivery is executing in. Consumers that must record a
   * durable execution fact build their services over this unit of work instead
   * of opening a nested transaction. */
  readonly application: UnitOfWork;
  readonly deliveryId: string;
  readonly leaseToken: number;
  key(action: string): string;
}
export interface EventConsumer {
  readonly spec: ConsumerSpec;
  handle(event: DomainEvent, context: ConsumerContext): ConsumerResult;
}
export class ConsumerRegistry {
  private readonly entries = new Map<string, EventConsumer>();
  register(consumer: EventConsumer): void {
    ConsumerSpecSchema.parse(consumer.spec);
    ensure(consumer.handle.constructor.name !== 'AsyncFunction', 'ASYNC_CONSUMER', 'Consumers must be synchronous');
    const id = consumerId(consumer.spec);
    ensure(!this.entries.has(id), 'DUPLICATE_CONSUMER', 'Consumer version already registered');
    this.entries.set(id, consumer);
  }
  get(id: string): EventConsumer { const c = this.entries.get(id); ensure(c, 'MISSING_CONSUMER', `Consumer ${id} is not loaded`); return c; }
  list(): readonly EventConsumer[] { return [...this.entries.values()]; }
}
export const taskDependencyReadiness: EventConsumer = {
  spec: { name: 'task-dependency-readiness', version: '1', eventTypes: ['task.completed', 'plan.changed'], ordered: true, retry: defaultRetry },
  handle(event, ctx) {
    const tasks = ctx.core.refreshFromEvent(event, ctx.key('readiness'));
    return { outcome: tasks.length ? 'APPLIED' : 'NOOP', detail: `${tasks.length} tasks became READY` };
  },
};
