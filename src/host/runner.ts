import { existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { SqliteAgentStore } from '../infrastructure/persistence/sqlite/agent-store.js';
import type { Core } from '../application/core.js';
import type { ExecutionKernel } from '../application/execution/kernel.js';
import type { BudgetService } from '../application/execution/budget.js';
import type { RuntimeSecurity } from '../application/security/runtime-security.js';
import type { RuntimeHost } from '../application/runtime-host.js';

/**
 * The single Host supervision loop.
 *
 * Owns the night window, PAUSE/RESUME, status publication, final report and the
 * graceful drain. It contains no Task logic: every decision about *what* to run
 * stays in TaskContinuationDriver / EventEngine, so there is exactly one state
 * machine whether the Host was started by the CLI or by the live harness.
 */
export interface HostRunnerInput {
  readonly host: RuntimeHost;
  readonly core: Core;
  readonly kernel: ExecutionKernel;
  readonly budget: BudgetService;
  readonly store: SqliteAgentStore;
  readonly security: RuntimeSecurity;
  readonly projectId: string;
  readonly planVersionId: string;
  readonly night: { readonly timezone: string; readonly start: string; readonly end: string };
  readonly control: { readonly statusPath: string; readonly reportPath: string };
  readonly dbPath: string;
  readonly pid: number;
  /** Facts the caller wants surfaced in status (worker identity, provider, ...). */
  readonly statusExtra?: () => Record<string, unknown>;
  readonly reportExtra?: () => Record<string, unknown>;
  readonly maxRunMs?: number;
  /** Called once after the loop stops, before shutdown. */
  readonly onStopped?: (state: string, reason: string | null) => void | Promise<void>;
}

export interface HostRunnerResult {
  readonly state: string;
  readonly reason: string | null;
  readonly startedAt: string;
  readonly endedAt: string;
}

function timeParts(nowIso: string, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(nowIso));
  return Number(parts.find(part => part.type === 'hour')?.value ?? '0') * 60 + Number(parts.find(part => part.type === 'minute')?.value ?? '0');
}
const parseMinute = (value: string): number => { const [hour, minute] = value.split(':').map(Number); return hour! * 60 + minute!; };

export function inNightWindow(nowIso: string, night: HostRunnerInput['night']): boolean {
  const current = timeParts(nowIso, night.timezone), start = parseMinute(night.start), end = parseMinute(night.end);
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

export function nextWindowStart(nowIso: string, night: HostRunnerInput['night']): string {
  const start = parseMinute(night.start), current = timeParts(nowIso, night.timezone);
  const minutes = (start - current + 1440) % 1440 || 1440;
  return new Date(Date.parse(nowIso) + minutes * 60000).toISOString();
}

export async function runHostLoop(input: HostRunnerInput): Promise<HostRunnerResult> {
  const { host, core, kernel, budget, store, security } = input;
  const continuation = host.autoContinuation as NonNullable<RuntimeHost['autoContinuation']>;
  const startedAt = host.security.now();
  const keyByTaskId = new Map(core.tasks(input.planVersionId).map(task => [task.id, task.spec.key]));
  let reportWritten = false, driverActive = false, finalState = 'RUNNING', finalReason: string | null = null, lastState = '', lastStatusAt = 0;

  const statusTasks = () => {
    const all = core.tasks(input.planVersionId);
    return {
      total: all.length,
      completed: all.filter(task => task.status === 'COMPLETED').length,
      accepted: all.filter(task => task.status === 'COMPLETED' && task.acceptanceId).length,
      ready: all.filter(task => task.status === 'READY').length,
      running: all.filter(task => ['DISPATCHING', 'RUNNING', 'REVIEW'].includes(task.status)).length,
      blocked: all.filter(task => ['BLOCKED', 'FAILED', 'CANCELLED'].includes(task.status)).length,
      keys: all.map(task => ({ key: task.spec.key, status: task.status, accepted: !!task.acceptanceId })),
    };
  };

  const writeReport = (state: string, reason: string | null) => {
    const planId = core.getVersion(input.planVersionId).planId;
    const report = continuation.costReport({ projectId: input.projectId, planId });
    const payload = {
      phase: '5C', state, reason, pid: input.pid,
      hostScope: host.assembly().verification_status,
      startedAt, endedAt: host.security.now(),
      window: input.night,
      status: continuation.status(), integration: continuation.integration?.status() ?? null,
      formal: continuation.integration?.status().formalStatus ?? 'NONE',
      tasks: statusTasks(), cost: report.json, markdown: report.markdown,
      ...(input.reportExtra?.() ?? {}),
    };
    writeFileSync(input.control.reportPath, JSON.stringify(payload, null, 2));
    writeFileSync(input.control.reportPath.replace(/\.json$/, '.md'), report.markdown);
    reportWritten = true;
  };

  const writeStatus = (state: string, extra: Record<string, unknown> = {}) => {
    const runStatus = continuation.status(), sessions = store.atomic(tx => tx.agentList('agent_sessions'));
    const operations = kernel.store.atomic(tx => tx.list('external_operations'));
    const evidenceRows = kernel.store.atomic(tx => tx.list('evidence_records'));
    const dbBytes = existsSync(input.dbPath) ? statSync(input.dbPath).size : 0;
    const walPath = `${input.dbPath}-wal`;
    const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    const fences = (host.components.db
      ? host.components.db.prepare('SELECT state, COUNT(*) AS n FROM workspace_fences GROUP BY state').all()
      : []) as { state: string; n: number }[];
    const payload = {
      state, pid: input.pid, startedAt, updatedAt: host.security.now(),
      reportPath: input.control.reportPath,
      evidence: { count: evidenceRows.length, bytes: evidenceRows.reduce((sum, row) => sum + (row.fileSize ?? 0), 0) },
      sqlite: { bytes: dbBytes, walBytes }, fences,
      window: { ...input.night, inWindow: inNightWindow(host.security.now(), input.night) },
      control: security.hostControl(input.projectId) ?? null,
      projectId: input.projectId, planVersionId: input.planVersionId,
      tasks: statusTasks(), currentTaskId: runStatus.currentTaskId,
      attempts: kernel.store.atomic(tx => tx.list('task_attempts')).map(attempt => ({ id: attempt.id, taskKey: keyByTaskId.get(attempt.taskId) ?? null, status: attempt.status, generation: attempt.executionGeneration })),
      sessions: { total: sessions.length, open: sessions.filter(s => s.status === 'OPEN').length, external: sessions.filter(s => s.externalSessionId).length },
      operations: { total: operations.length, unknown: operations.filter(o => ['UNKNOWN', 'MANUAL_REVIEW', 'RECONCILING'].includes(o.status)).length, unsettled: budget.unresolved().length },
      runStatus: {
        active: runStatus.active, running: runStatus.running, paused: runStatus.paused, lastError: runStatus.lastError, currentStep: runStatus.currentStep,
        planning: runStatus.planning, progress: runStatus.progress, continuation: runStatus.continuation,
        recovery: runStatus.recovery, repairsIssued: runStatus.repairsIssued, humanActionsOpen: runStatus.humanActionsOpen,
      },
      // The Git facts behind the acceptance snapshot, so a later reader can test
      // whether the accepted source still is the source on disk.
      integration: continuation.integration?.status() ?? null,
      ...(input.statusExtra?.() ?? {}),
      ...extra,
    };
    const temporary = `${input.control.statusPath}.tmp`;
    writeFileSync(temporary, JSON.stringify(payload, null, 2));
    renameSync(temporary, input.control.statusPath);
  };

  const waitWhileRunning = async (limitMs: number) => {
    const deadline = Date.now() + limitMs;
    while (continuation.status().running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
  };

  const startedMs = Date.now();
  try {
    while (true) {
      const control = security.hostControl(input.projectId)?.action ?? null;
      const inWindow = inNightWindow(host.security.now(), input.night);
      if (control === 'STOP_REQUESTED' || control === 'STOPPED') {
        finalState = 'STOPPING'; finalReason = 'operator stop requested'; writeStatus(finalState);
        try { host.egress?.cancelLive('HOST_CANCELLED'); } catch { /* durable state remains */ }
        continuation.stop(); await waitWhileRunning(120000); finalState = 'STOPPED'; break;
      }
      const formal = continuation.integration?.status().formalStatus;
      if (formal === 'READY_FOR_HUMAN_ACCEPTANCE') { finalState = 'READY_FOR_HUMAN_ACCEPTANCE'; finalReason = 'formal acceptance reached'; break; }
      if (formal === 'FAILED') { finalState = 'BLOCKED_HUMAN_ACTION'; finalReason = 'formal integration failed'; break; }
      if (input.maxRunMs && Date.now() - startedMs >= input.maxRunMs) { finalState = 'STOPPED'; finalReason = 'maxRunMs reached'; break; }
      if (control === 'PAUSE_REQUESTED' || control === 'PAUSED') {
        if (driverActive) { continuation.stop(); driverActive = false; await waitWhileRunning(120000); }
        const stillRunning = continuation.status().running;
        finalState = stillRunning ? 'DRAINING' : 'PAUSED';
        finalReason = stillRunning ? 'operator pause; in-flight work is draining' : 'operator pause';
        writeStatus(finalState, { liveRequests: host.egress?.status().live_requests ?? 0, openSessions: store.atomic(tx => tx.agentList('agent_sessions')).filter(s => s.status !== 'CLOSED').length });
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }
      if (!inWindow) {
        if (driverActive) { continuation.stop(); driverActive = false; await waitWhileRunning(120000); }
        const next = nextWindowStart(host.security.now(), input.night);
        finalState = 'WAITING_FOR_WINDOW'; finalReason = `next window at ${next}`;
        writeStatus(finalState, { nextWindowAt: next });
        await new Promise(resolve => setTimeout(resolve, Math.max(2000, Math.min(5000, Date.parse(next) - Date.now()))));
        continue;
      }
      if (!driverActive) { continuation.start(); driverActive = true; }
      const tasksNow = statusTasks(), runStatus = continuation.status();
      finalState = runStatus.running ? 'RUNNING' : tasksNow.running > 0 ? 'RUNNING' : tasksNow.ready > 0 ? 'RUNNING' : tasksNow.blocked > 0 ? 'BLOCKED_HUMAN_ACTION' : 'IDLE';
      if (finalState !== lastState || Date.now() - lastStatusAt >= 5000) { lastState = finalState; lastStatusAt = Date.now(); writeStatus(finalState); }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  catch (error) {
    finalState = 'BLOCKED_HUMAN_ACTION';
    finalReason = error instanceof Error ? error.message.slice(0, 500) : 'HOST_ERROR';
    try { writeStatus(finalState, { error: finalReason }); } catch { /* best effort */ }
  }
  finally {
    try { continuation.stop(); await waitWhileRunning(120000); } catch { /* durable facts remain */ }
    if (!reportWritten) { try { writeReport(finalState, finalReason); } catch { /* report failure is visible in status */ } }
    try { writeStatus(finalState, { reason: finalReason }); } catch { /* best effort */ }
    try { await input.onStopped?.(finalState, finalReason); } catch { /* durable facts remain */ }
  }
  return { state: finalState, reason: finalReason, startedAt, endedAt: host.security.now() };
}
