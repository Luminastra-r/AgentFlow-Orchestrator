import type { EventEngine } from '../events/engine.js';
import { EventWorker } from '../events/worker.js';
import type { WakeSignal } from '../../ports/event-store.js';
import type { AgentOrchestrator } from './orchestrator.js';
import { ensure } from '../../domain/errors.js';
// Reuses EventWorker/Inbox. The deferred pump never performs network calls
// inside a consumer transaction and never creates new external submissions.
export class AgentWorker {
    private readonly worker: EventWorker;
    private running = false;
    private unsubscribe: (() => void) | undefined;
    private pending: ReturnType<typeof setImmediate> | undefined;
    private timer: ReturnType<typeof setInterval> | undefined;
    lastError: string | null = null;
    readonly stopped: Promise<void>;
    constructor(readonly engine: EventEngine, readonly orchestrator: AgentOrchestrator, readonly id: string, private readonly signal: WakeSignal, private readonly scanMs = 5000) { this.worker = new EventWorker(engine, id, signal, scanMs); this.stopped = this.worker.stopped; void this.stopped.then(() => this.cleanup()); }
    start() {
        ensure(!this.running, 'WORKER_RUNNING', 'Agent Worker already running');
        this.orchestrator.recover();
        this.running = true;
        this.unsubscribe = this.signal.subscribe(() => this.wake());
        try {
            this.worker.start();
            this.timer = setInterval(() => this.wake(), this.scanMs);
            this.wake();
        }
        catch (error) {
            this.cleanup();
            throw error;
        }
    }
    private wake() {
        if (!this.running || this.pending)
            return;
        this.pending = setImmediate(() => {
            this.pending = undefined;
            if (!this.running)
                return;
            try {
                this.orchestrator.pump();
            }
            catch {
                this.lastError = 'Agent observation processing failed; durable work retained for review';
                this.stop();
            }
        });
    }
    private cleanup() {
        this.running = false;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        if (this.pending)
            clearImmediate(this.pending);
        if (this.timer)
            clearInterval(this.timer);
        this.pending = undefined;
        this.timer = undefined;
    }
    stop() { this.cleanup(); this.worker.stop(); }
}
