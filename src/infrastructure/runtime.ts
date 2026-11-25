import { createHash, randomUUID } from 'node:crypto';
import { canonical } from '../domain/serialization.js';
import type { Runtime } from '../ports/unit-of-work.js';
export const runtime: Runtime = {
  id: randomUUID,
  now: () => new Date().toISOString(),
  hash: value => createHash('sha256').update(canonical(value)).digest('hex'),
};
