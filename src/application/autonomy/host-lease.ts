import type { DatabaseSync } from 'node:sqlite';
import { ensure } from '../../domain/errors.js';

export interface HostLeaseConfig {
  readonly projectId: string;
  readonly hostInstanceId: string;
  readonly owner?: string;
  readonly ttlMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => string;
}

export interface HostLeaseRow {
  readonly project_id: string;
  readonly host_instance_id: string;
  readonly owner: string;
  readonly generation: number;
  readonly expires_at: string;
  readonly heartbeat_at: string;
  readonly updated_at: string;
}

export type HostLeaseAcquireResult =
  | { readonly acquired: true; readonly generation: number; readonly expiresAt: string; readonly holder: string }
  | { readonly acquired: false; readonly code: 'HOST_LEASE_HELD' | 'HOST_LEASE_BUSY'; readonly holder: string | null; readonly generation: number | null; readonly expiresAt: string | null; readonly reason: string };

/** Durable single-owner lease over the existing SQLite database.
 * Only the exact host instance + generation may pump, block or close work.
 * An expired lease is taken over with a new generation; the old owner can
 * never renew, release or overwrite the new owner's row. */
export class HostLeaseService {
  private readonly ttlMs: number;
  private readonly heartbeatMs: number;
  private readonly owner: string;
  private readonly now: () => string;
  private generation: number | null = null;
  private expiresAt: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly db: DatabaseSync, private readonly config: HostLeaseConfig) {
    ensure(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='host_leases'").get() !== undefined, 'HOST_LEASE_SCHEMA', 'Migration 012 host lease schema is required');
    ensure(Number.isSafeInteger(config.ttlMs ?? 60000) && (config.ttlMs ?? 60000) >= 5000, 'HOST_LEASE_CONFIG', 'Host lease TTL must be at least 5000ms');
    ensure(Number.isSafeInteger(config.heartbeatMs ?? 5000) && (config.heartbeatMs ?? 5000) >= 250, 'HOST_LEASE_CONFIG', 'Host lease heartbeat must be at least 250ms');
    this.ttlMs = config.ttlMs ?? 60000;
    this.heartbeatMs = Math.min(config.heartbeatMs ?? 5000, this.ttlMs - 1000);
    this.owner = config.owner ?? `${config.hostInstanceId}|${process.pid}`;
    this.now = config.now ?? (() => new Date().toISOString());
  }

  private row(): HostLeaseRow | undefined {
    return this.db.prepare('SELECT project_id,host_instance_id,owner,generation,expires_at,heartbeat_at,updated_at FROM host_leases WHERE project_id=?').get(this.config.projectId) as HostLeaseRow | undefined;
  }

  acquire(): HostLeaseAcquireResult {
    const now = this.now(), expires = new Date(Date.parse(now) + this.ttlMs).toISOString();
    try { this.db.exec('BEGIN IMMEDIATE'); }
    catch (error) { return { acquired: false, code: 'HOST_LEASE_BUSY', holder: null, generation: null, expiresAt: null, reason: `Lease transaction could not start: ${error instanceof Error ? error.message.slice(0, 200) : 'busy'}` }; }
    try {
      const current = this.row();
      if (current && current.host_instance_id !== this.config.hostInstanceId && current.expires_at > now) {
        this.db.exec('COMMIT');
        return { acquired: false, code: 'HOST_LEASE_HELD', holder: current.host_instance_id, generation: current.generation, expiresAt: current.expires_at, reason: `Host lease is held by ${current.host_instance_id} until ${current.expires_at}` };
      }
      const generation = current === undefined ? 1 : current.host_instance_id === this.config.hostInstanceId ? current.generation : current.generation + 1;
      this.db.prepare(`INSERT INTO host_leases(project_id,host_instance_id,owner,generation,expires_at,heartbeat_at,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(project_id) DO UPDATE SET host_instance_id=excluded.host_instance_id,owner=excluded.owner,generation=excluded.generation,expires_at=excluded.expires_at,heartbeat_at=excluded.heartbeat_at,updated_at=excluded.updated_at`)
        .run(this.config.projectId, this.config.hostInstanceId, this.owner, generation, expires, now, now);
      this.db.exec('COMMIT');
      this.generation = generation; this.expiresAt = expires;
      return { acquired: true, generation, expiresAt: expires, holder: this.config.hostInstanceId };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      return { acquired: false, code: 'HOST_LEASE_BUSY', holder: null, generation: null, expiresAt: null, reason: `Lease acquisition failed: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}` };
    }
  }

  /** Extends only the exact live generation. An expired row is never revived;
   * the host must stop and let a replacement host acquire a new generation. */
  renew(): boolean {
    if (this.generation === null) return false;
    try {
      const now = this.now(), expires = new Date(Date.parse(now) + this.ttlMs).toISOString();
      const result = this.db.prepare('UPDATE host_leases SET expires_at=?,heartbeat_at=?,updated_at=? WHERE project_id=? AND host_instance_id=? AND generation=? AND expires_at>?')
        .run(expires, now, now, this.config.projectId, this.config.hostInstanceId, this.generation, now);
      if (Number(result.changes) > 0) { this.expiresAt = expires; return true; }
      return false;
    } catch { return false; }
  }

  isHeld(): boolean {
    if (this.generation === null) return false;
    try {
      const row = this.row();
      return row !== undefined && row.host_instance_id === this.config.hostInstanceId && row.generation === this.generation && row.expires_at > this.now();
    } catch { return false; }
  }

  assertHeld(): void {
    ensure(this.isHeld(), 'HOST_LEASE_LOST', 'This Host no longer owns the project execution lease');
  }

  release(): boolean {
    if (this.generation === null) return false;
    try {
      const result = this.db.prepare('DELETE FROM host_leases WHERE project_id=? AND host_instance_id=? AND generation=?')
        .run(this.config.projectId, this.config.hostInstanceId, this.generation);
      return Number(result.changes) > 0;
    } catch { return false; }
  }

  startHeartbeat(onLost: (reason: string) => void): void {
    this.stop();
    this.timer = setInterval(() => {
      if (!this.renew()) { this.stop(); onLost('HOST_LEASE_LOST'); }
    }, this.heartbeatMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): Readonly<Record<string, unknown>> {
    try {
      const row = this.row();
      return {
        held: this.isHeld(),
        projectId: this.config.projectId,
        hostInstanceId: this.config.hostInstanceId,
        owner: row?.owner ?? this.owner,
        generation: row?.generation ?? this.generation,
        expiresAt: row?.expires_at ?? this.expiresAt,
        heartbeatAt: row?.heartbeat_at ?? null,
        holder: row?.host_instance_id ?? null,
      };
    } catch {
      return { held: false, projectId: this.config.projectId, hostInstanceId: this.config.hostInstanceId, error: 'LEASE_STATUS_UNAVAILABLE' };
    }
  }
}
