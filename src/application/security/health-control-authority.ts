import type { EventConsumer } from '../events/consumer.js';
const trusted=new WeakSet<EventConsumer>();
export function markHealthControlConsumer<T extends EventConsumer>(consumer:T):T {trusted.add(consumer);return consumer;}
export function isHealthControlConsumer(consumer:EventConsumer){return trusted.has(consumer);}
