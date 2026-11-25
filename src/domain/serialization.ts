import { ensure } from './errors.js';

// Stable JSON, rejecting values that JSON.stringify would silently erase.
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { ensure(Number.isFinite(value), 'INVALID_JSON', 'Finite numbers required'); return JSON.stringify(value); }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  ensure(typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype, 'INVALID_JSON', 'Only plain JSON values are allowed');
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(k => `${JSON.stringify(k)}:${canonical(object[k])}`).join(',')}}`;
}
