import type { DatabaseSync } from 'node:sqlite';
import { ensure } from '../../domain/errors.js';
import { WorkspaceFence, workspaceIdentity, type WorkspaceFenceToken } from '../../infrastructure/persistence/sqlite/workspace-fence.js';

/** Stable owner key persisted in workspace_fences. It binds the held fence to the
 * exact Task/Attempt/Generation/Operation/Session that may write. The encoding is
 * derivable after a restart without additional schema, so recovery can attribute
 * an orphaned hold instead of unlocking it blindly. */
export interface AgentWriterBinding {
  readonly projectId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly executionGeneration: number;
  readonly operationId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
}
export interface AgentWriterLease {
  readonly token: WorkspaceFenceToken;
  readonly operationId: string;
  readonly attemptId: string;
  readonly sessionId: string;
}
export interface PersistedFenceRow {
  readonly identity: string;
  readonly owner: string;
  readonly generation: number;
}
const OWNER_PREFIX = 'agent-writer|v1|';
export function agentWriterOwner(binding: Omit<AgentWriterBinding, 'workspaceRoot'>): string {
  ensure(Number.isSafeInteger(binding.executionGeneration) && binding.executionGeneration > 0, 'WRITER_FENCE_BINDING', 'Execution generation required');
  return `${OWNER_PREFIX}${binding.projectId}|${binding.taskId}|${binding.attemptId}|${binding.executionGeneration}|${binding.operationId}|${binding.sessionId}`;
}
export function parseAgentWriterOwner(owner: string): { projectId: string; taskId: string; attemptId: string; executionGeneration: number; operationId: string; sessionId: string } | null {
  if (!owner.startsWith(OWNER_PREFIX)) return null;
  const parts = owner.slice(OWNER_PREFIX.length).split('|');
  if (parts.length !== 6 || parts.some(p => p.length === 0 || p.length > 200)) return null;
  const generation = Number(parts[3]);
  if (!Number.isSafeInteger(generation) || generation <= 0) return null;
  return { projectId: parts[0]!, taskId: parts[1]!, attemptId: parts[2]!, executionGeneration: generation, operationId: parts[4]!, sessionId: parts[5]! };
}

/** Managed Agent writers and the TEST_ONLY formal verifier share one SQLite fence.
 * A Writer hold is acquired before any prompt can produce files and is released
 * only for a proven end (never-sent operation or an observed ACP session close).
 * This is coordination, not an OS sandbox, and it cannot exclude manual edits. */
export class AgentWorkspaceWriterFence {
  private readonly fence: WorkspaceFence;
  constructor(readonly database: DatabaseSync) { this.fence = new WorkspaceFence(database); }
  acquire(binding: AgentWriterBinding): AgentWriterLease {
    const token = this.fence.acquire(binding.workspaceRoot, agentWriterOwner(binding));
    return { token, operationId: binding.operationId, attemptId: binding.attemptId, sessionId: binding.sessionId };
  }
  /** Re-attach only to the exact persisted owner; never steals another hold. */
  acquireOrAttach(binding: AgentWriterBinding): AgentWriterLease {
    const identity = workspaceIdentity(binding.workspaceRoot), owner = agentWriterOwner(binding);
    const row = this.database.prepare("SELECT generation FROM workspace_fences WHERE identity=? AND owner=? AND state='HELD'").get(identity, owner);
    if (!row) return this.acquire(binding);
    const generation = Number(row.generation);
    ensure(Number.isSafeInteger(generation) && generation > 0, 'STALE_WORKSPACE_FENCE', 'Persisted writer fence generation is invalid');
    return { token: { identity, owner, generation }, operationId: binding.operationId, attemptId: binding.attemptId, sessionId: binding.sessionId };
  }
  assertHeld(lease: AgentWriterLease, workspaceRoot: string): void { this.fence.assertHeldForPath(lease.token, workspaceRoot); }
  release(lease: AgentWriterLease): void { this.fence.release(lease.token); }
  quarantine(lease: AgentWriterLease): void { this.fence.quarantine(lease.token); }
  held(): readonly PersistedFenceRow[] {
    return this.database.prepare("SELECT identity,owner,generation FROM workspace_fences WHERE state='HELD' ORDER BY identity").all()
      .map(r => ({ identity: String(r.identity), owner: String(r.owner), generation: Number(r.generation) }));
  }
  releaseRow(row: PersistedFenceRow): void { this.fence.release({ identity: row.identity, owner: row.owner, generation: row.generation }); }
  quarantineRow(row: PersistedFenceRow): void { this.fence.quarantine({ identity: row.identity, owner: row.owner, generation: row.generation }); }
}
