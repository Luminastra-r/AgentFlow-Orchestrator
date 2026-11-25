import { ensure } from '../../domain/errors.js';
import { classify } from '../../domain/event/engine.js';
import type { WakeSignal } from '../../ports/event-store.js';
import type { EventEngine } from './engine.js';

export class EventWorker {
  private running = false;
  private ended = false;
  private pending: ReturnType<typeof setImmediate> | undefined;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private recoverAt = 0;
  private resolveStopped: (() => void) | undefined;
  readonly stopped: Promise<void>;
  constructor(readonly engine: EventEngine, readonly id: string, private readonly signal: WakeSignal, readonly scanIntervalMs = 5000) {
    ensure(Number.isInteger(scanIntervalMs) && scanIntervalMs >= 10 && scanIntervalMs <= 60000, 'INVALID_SCAN_INTERVAL', 'Recovery scan interval must be 10..60000ms');
    this.stopped = new Promise(resolve => { this.resolveStopped = resolve; });
  }
  start(): void {
    ensure(!this.running && !this.ended, 'WORKER_RUNNING', 'Worker already running or stopped');
    this.engine.workerState(this.id, 'STARTING');
    try {
      this.engine.recover();
      this.engine.workerState(this.id, 'RUNNING');
      this.running = true;
      this.recoverAt = Date.parse(this.engine.runtime.now()) + this.scanIntervalMs;
      this.unsubscribe = this.signal.subscribe(() => this.wake());
      this.wake();
    } catch (error) { this.engine.workerState(this.id, 'STOPPED', classify(error).message); throw error; }
  }
  wake(): void {
    if (!this.running || this.pending) return;
    if (this.timeout) clearTimeout(this.timeout);
    this.pending = setImmediate(() => { this.pending = undefined; this.pump(); });
  }
  private pump(): void {
    if (!this.running) return;
    try {
      const record = this.engine.status().workers.find(w => w.id === this.id);
      if (record?.state === 'STOP_REQUESTED') { this.stop(); return; }
      const now = Date.parse(this.engine.runtime.now());
      if (now >= this.recoverAt) { this.engine.recover(); this.recoverAt = now + this.scanIntervalMs; }
      const work = this.engine.tick(this.id);
      this.engine.workerState(this.id, 'RUNNING');
      if (work) { this.wake(); return; }
      const due = this.engine.nextWake();
      const delay = Math.max(1, Math.min(this.recoverAt - now, due ? Date.parse(due) - now : this.scanIntervalMs));
      this.timeout = setTimeout(() => { this.timeout = undefined; this.wake(); }, delay);
    } catch (error) {
      try { this.engine.workerState(this.id, 'RUNNING', classify(error).message); } catch { /* recovery retains durable jobs */ }
      this.timeout = setTimeout(() => { this.timeout = undefined; this.wake(); }, this.scanIntervalMs);
    }
  }
  stop(): void {
    if (this.ended) return;
    this.ended = true;
    this.running = false;
    this.unsubscribe?.(); this.unsubscribe = undefined;
    if (this.pending) clearImmediate(this.pending);
    if (this.timeout) clearTimeout(this.timeout);
    this.pending = undefined; this.timeout = undefined;
    try { this.engine.workerState(this.id, 'STOPPED'); } finally { this.resolveStopped?.(); }
  }
}
