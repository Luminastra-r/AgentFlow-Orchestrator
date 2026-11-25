import type { TestContext } from 'node:test';
import { EventEngine, ConsumerRegistry, SqliteEventStore, runtime, defaultRetry, type EventConsumer, type Runtime, type ConsumerSpec, type Project, type DomainEvent } from '../../src/index.js';
import { fixture } from './helpers.js';
export class FakeClock implements Runtime {
  private value = Date.parse(runtime.now());
  now = (): string => new Date(this.value).toISOString();
  id = runtime.id; hash = runtime.hash;
  advance(ms: number): void { this.value += ms; }
  set(value: string): void { this.value = Date.parse(value); }
}
export const noOp = (name = 'noop', eventTypes = ['external.message_received'], extra: Partial<ConsumerSpec> = {}): EventConsumer => ({
  spec: { name, version: '1', eventTypes, ordered: true, retry: { ...defaultRetry, jitter: 0, baseDelayMs: 10 }, ...extra },
  handle: () => ({ outcome: 'NOOP', detail: 'Observed' }),
});
interface EventFixture extends ReturnType<typeof fixture> {
  clock: FakeClock; registry: ConsumerRegistry; store: SqliteEventStore; engine: EventEngine; project: Project;
  send(messageId?: string, projectId?: string): DomainEvent;
}
export function eventFixture(t: TestContext, consumers: readonly EventConsumer[] = [noOp()]): EventFixture {
  const f = fixture(t), clock = new FakeClock(), registry = new ConsumerRegistry();
  for (const c of consumers) registry.register(c);
  const store = new SqliteEventStore(f.db), engine = new EventEngine(store, registry, clock, () => 0.5);
  const project = f.core.createProject({ name: 'Input', repositoryPath: 'D:\\events' }, 'input-project');
  engine.register();
  const send = (messageId = runtime.id(), projectId = project.id) => engine.receiveExternal({ producer: 'test', messageId, projectId, body: { value: 1 } });
  return { ...f, clock, registry, store, engine, project, send };
}
export function drain(engine: EventEngine, owner = 'test', limit = 1000): void {
  let n = 0; while (engine.tick(owner) > 0) { if (++n >= limit) throw new Error('Possible event storm'); }
}
