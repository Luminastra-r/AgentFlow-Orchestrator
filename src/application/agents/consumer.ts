import type { EventConsumer } from '../events/consumer.js';
import { defaultRetry } from '../../domain/event/engine.js';
export const agentObservationConsumer: EventConsumer = {
    spec: { name: 'agent-observation', version: '1', eventTypes: ['agent.normalized'], ordered: true, retry: defaultRetry },
    handle(event, context) { const queued = context.core.enqueueAgentObservation(event, context.key('observe')); return { outcome: 'APPLIED', detail: `Agent observation queued as ${queued.id}` }; }
};
