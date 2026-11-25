import type { DatabaseSync } from 'node:sqlite';
import type { WakeSignal } from '../../../ports/event-store.js';
const signals = new WeakMap<DatabaseSync, WakeSignal>();
export function notificationsFor(db: DatabaseSync): WakeSignal {
  let signal = signals.get(db);
  if (!signal) {
    const listeners = new Set<() => void>();
    signal = { subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
      notify() { for (const fn of listeners) { try { fn(); } catch { /* A wake hint cannot undo a committed transaction. */ } } } };
    signals.set(db, signal);
  }
  return signal;
}
