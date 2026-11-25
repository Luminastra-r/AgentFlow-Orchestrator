import type { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { isAbsolute, normalize, relative, sep } from 'node:path';
import { ensure } from '../../../domain/errors.js';

export interface WorkspaceFenceToken { readonly identity: string; readonly owner: string; readonly generation: number }
/** Canonical physical directory, shared by all AgentFlow operations on that directory.
 * This is not a lock against external writers or a replacement for OS isolation. */
export function workspaceIdentity(path: string): string {
  ensure(isAbsolute(path), 'WORKSPACE_IDENTITY', 'Workspace path must be absolute');
  const canonical = normalize(realpathSync(path));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}
export class WorkspaceFence {
  constructor(private readonly db: DatabaseSync) {}
  private atomic<T>(f: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = f(); this.db.exec('COMMIT'); return value; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  acquire(path: string, owner: string): WorkspaceFenceToken {
    const identity = workspaceIdentity(path);
    ensure(owner.trim().length > 0 && owner.length <= 4000, 'WORKSPACE_OWNER', 'Owner is required');
    return this.atomic(() => {
      const overlaps = (a: string, b: string) => {
        const r = relative(a, b);
        return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r));
      };
      const active = this.db.prepare("SELECT identity FROM workspace_fences WHERE state <> 'RELEASED'").all();
      ensure(!active.some(r => overlaps(String(r.identity), identity) || overlaps(identity, String(r.identity))), 'WORKSPACE_BUSY', 'Overlapping workspace is held or quarantined');
      const row = this.db.prepare('SELECT generation,state FROM workspace_fences WHERE identity=?').get(identity);
      ensure(!row || row.state === 'RELEASED', 'WORKSPACE_BUSY', 'Workspace held or quarantined; explicit recovery required');
      const generation = row ? Number(row.generation) + 1 : 1;
      ensure(Number.isSafeInteger(generation), 'WORKSPACE_GENERATION', 'Workspace fence generation exhausted');
      const now = new Date().toISOString();
      if (row) this.db.prepare("UPDATE workspace_fences SET generation=?,owner=?,state='HELD',updated_at=? WHERE identity=? AND state='RELEASED'").run(generation, owner, now, identity);
      else this.db.prepare("INSERT INTO workspace_fences(identity,generation,owner,state,updated_at) VALUES(?,?,?,'HELD',?)").run(identity, generation, owner, now);
      return {identity,owner,generation};
    });
  }
  assertHeld(token: WorkspaceFenceToken): void {
    const row = this.db.prepare('SELECT identity FROM workspace_fences WHERE identity=? AND owner=? AND generation=? AND state=\'HELD\'').get(token.identity,token.owner,token.generation);
    ensure(row, 'STALE_WORKSPACE_FENCE', 'Workspace fence is not current');
  }
  /** Recheck both persisted ownership and the current canonical directory.
   * The caller must invoke this within its own commit transaction where needed. */
  assertHeldForPath(token: WorkspaceFenceToken, path: string): void {
    ensure(workspaceIdentity(path) === token.identity, 'STALE_WORKSPACE_IDENTITY', 'Workspace path no longer identifies the acquired directory');
    this.assertHeld(token);
  }
  /** Trusted host only: release is permitted only after independently proven quiescence. */
  release(token: WorkspaceFenceToken): void { this.move(token, 'RELEASED'); }
  /** Quarantine is durable: time alone never clears an unknown writer. */
  quarantine(token: WorkspaceFenceToken): void { this.move(token, 'QUARANTINED'); }
  /** Idempotent settlement used by trusted resource lifecycles. It never steals
   * another owner's hold: owner and generation must still match. */
  tryRelease(token: WorkspaceFenceToken): 'RELEASED' | 'ALREADY_RELEASED' | 'QUARANTINED' | 'MISSING' {
    return this.atomic(() => {
      const row = this.db.prepare('SELECT owner,generation,state FROM workspace_fences WHERE identity=?').get(token.identity) as { owner?: string; generation?: number; state?: string } | undefined;
      if (!row) return 'MISSING';
      if (String(row.owner) !== token.owner || Number(row.generation) !== token.generation) return 'MISSING';
      if (row.state === 'RELEASED') return 'ALREADY_RELEASED';
      if (row.state !== 'HELD') return 'QUARANTINED';
      this.db.prepare("UPDATE workspace_fences SET state='RELEASED',updated_at=? WHERE identity=? AND owner=? AND generation=? AND state='HELD'").run(new Date().toISOString(), token.identity, token.owner, token.generation);
      return 'RELEASED';
    });
  }
  tryQuarantine(token: WorkspaceFenceToken): boolean {
    return this.atomic(() => {
      const row = this.db.prepare('SELECT owner,generation,state FROM workspace_fences WHERE identity=?').get(token.identity) as { owner?: string; generation?: number; state?: string } | undefined;
      if (!row || String(row.owner) !== token.owner || Number(row.generation) !== token.generation || row.state !== 'HELD') return false;
      this.db.prepare("UPDATE workspace_fences SET state='QUARANTINED',updated_at=? WHERE identity=? AND owner=? AND generation=? AND state='HELD'").run(new Date().toISOString(), token.identity, token.owner, token.generation);
      return true;
    });
  }
  stateOf(token: WorkspaceFenceToken): 'HELD' | 'QUARANTINED' | 'RELEASED' | 'MISSING' {
    const row = this.db.prepare('SELECT owner,generation,state FROM workspace_fences WHERE identity=?').get(token.identity) as { owner?: string; generation?: number; state?: string } | undefined;
    if (!row || String(row.owner) !== token.owner || Number(row.generation) !== token.generation) return 'MISSING';
    return row.state === 'HELD' || row.state === 'QUARANTINED' || row.state === 'RELEASED' ? row.state : 'MISSING';
  }
  private move(token: WorkspaceFenceToken, state: 'RELEASED' | 'QUARANTINED'): void {
    this.atomic(() => {
      this.assertHeld(token);
      const result = this.db.prepare("UPDATE workspace_fences SET state=?,updated_at=? WHERE identity=? AND owner=? AND generation=? AND state='HELD'").run(state,new Date().toISOString(),token.identity,token.owner,token.generation);
      ensure(result.changes === 1, 'STALE_WORKSPACE_FENCE', 'Workspace fence changed');
    });
  }
}
