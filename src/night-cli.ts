import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import {
  Core, openDatabase, migrate, SqliteUnitOfWork, runtime, ExecutionKernel, SqliteExecutionStore,
  LocalEvidenceFiles, EvidenceService, BudgetService, AttemptService, OperationService, SqliteAgentStore, RuntimeSecurity,
  Id,
} from './index.js';
import { acceptanceMigrations } from './infrastructure/persistence/sqlite/database.js';
import { HumanActionService, CostReportService } from './index.js';

const [databasePath, projectIdRaw, command, ...args] = process.argv.slice(2);
const commands = ['status', 'tasks', 'sessions', 'costs', 'actions', 'report', 'pause', 'resume', 'stop', 'resolve', 'retry', 'reconcile-agent', 'release-fence', 'release-integration-fence', 'cancel-prepared'] as const;
type Command = typeof commands[number];
if (!databasePath || !projectIdRaw || !command || !commands.includes(command as Command)) {
  console.log('Usage: node dist/src/night-cli.js <database-path> <project-id> <status|tasks|sessions|costs|actions|report|pause|resume|stop|resolve|retry|reconcile-agent|release-fence|release-integration-fence|cancel-prepared> [--actor name] [--reason text] [--request id|--task key] [--decision AUTHORIZE_REPAIR|REQUEST_REPLAN|REJECTED|ACKNOWLEDGED] [--force-after-unknown --acknowledge-unknown-cost]');
  process.exitCode = 1;
} else {
  const path = resolve(databasePath), projectId = Id.parse(projectIdRaw), selected = command as Command;
  const flag = (name: string): string | undefined => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : undefined; };
  const actor = z.string().min(1).max(200).parse(flag('actor') ?? 'night-cli'), reason = flag('reason') ?? null;
  const db = openDatabase(path);
  try {
    migrate(db, acceptanceMigrations);
    const core = new Core(new SqliteUnitOfWork(db), runtime), kernel = new ExecutionKernel(new SqliteExecutionStore(db), runtime);
    const evidenceRoot = flag('evidence-root') ?? (existsSync(resolve(dirname(path), 'evidence')) ? resolve(dirname(path), 'evidence') : `${path}.evidence`);
    const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(evidenceRoot)), budget = new BudgetService(kernel, evidence), attempts = new AttemptService(kernel, evidence);
    const security = new RuntimeSecurity(db), humanActions = new HumanActionService({ kernel, evidence });
    const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2));
    const dirtyPaths = (worktreePath: string): string[] => execFileSync('git', ['-C', worktreePath, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8', timeout: 30000, windowsHide: true })
      .split(/\r?\n/).filter(Boolean).map(line => {
        const body = line.replace(/^\s*[A-Z?!]{1,2}\s+/, '').trim();
        const arrow = body.indexOf(' -> ');
        return (arrow >= 0 ? body.slice(arrow + 4) : body).replace(/\\/g, '/');
      });
    /** A real model patch may survive after its prompt timed out. The operator can
     * preserve it only when every changed path is an approved Task output; the
     * next Attempt attaches this settled worktree and accepts or repairs it. */
    const preservedChanges = (worktreePath: string, task: { spec: { expectedOutputs: readonly string[] } }, dirty: readonly string[]) => {
      const approved = new Set(task.spec.expectedOutputs.map(path => path.replace(/\\/g, '/')));
      const unexpected = dirty.filter(path => !approved.has(path));
      if (unexpected.length) throw new Error(`NIGHT_WORKTREE_UNEXPECTED_DIRTY: ${unexpected.join(',')}`);
      return dirty.map(path => ({ path, sha256: createHash('sha256').update(readFileSync(join(worktreePath, path))).digest('hex') }));
    };
    const project = core.getProject(projectId);
    const requestedPlan = flag('plan');
    const plan = requestedPlan ? core.getPlan(Id.parse(requestedPlan)) : kernel.store.atomic(tx => tx.repositories.plans.list().filter(item => item.projectId === projectId).at(-1));
    if (plan && plan.projectId !== projectId) throw new Error('NIGHT_PLAN_SCOPE: plan belongs to another project');
    const version = plan?.activeVersionId ? core.getVersion(plan.activeVersionId) : null;
    const tasks = version ? core.tasks(version.id) : [];
    const statusPath = flag('status-file') ?? `${path}.night-status.json`;
    const readStatus = (): unknown => { try { return JSON.parse(readFileSync(statusPath, 'utf8')) as unknown; } catch { return null; } };
    if (selected === 'status') {
      const operations = kernel.store.atomic(tx => tx.list('external_operations')), reservations = budget.unresolved();
      const sessions = new SqliteAgentStore(db).atomic(tx => tx.agentList('agent_sessions'));
      const counts = (values: readonly string[]) => Object.fromEntries(values.map(value => [value, values.filter(item => item === value).length]));
      print({
        project: { id: project.id, name: project.name, repositoryPath: project.repositoryPath }, plan: plan ? { id: plan.id, activeVersionId: plan.activeVersionId ?? null } : null,
        version: version ? { id: version.id, status: version.status, tasks: tasks.length } : null,
        control: security.hostControl(projectId) ?? null,
        host: readStatus(),
        tasks: counts(tasks.map(task => task.status)),
        attempts: kernel.store.atomic(tx => tx.list('task_attempts')).length,
        sessions: counts(sessions.map(session => session.status)),
        operations: counts(operations.map(operation => operation.status)),
        unresolvedReservations: reservations.length,
        unknownOperations: operations.filter(operation => ['UNKNOWN', 'MANUAL_REVIEW', 'RECONCILING'].includes(operation.status)).map(operation => operation.id),
        humanActions: humanActions.list(projectId).filter(view => view.status === 'OPEN').length,
        generatedAt: runtime.now(),
      });
    } else if (selected === 'tasks') {
      const allAttempts = kernel.store.atomic(tx => tx.list('task_attempts')), gates = kernel.store.atomic(tx => tx.list('execution_gate_results'));
      print(tasks.map(task => ({
        key: task.spec.key, title: task.spec.title, status: task.status, accepted: !!task.acceptanceId, reason: task.reason,
        requirements: task.spec.requirementIds, expectedOutputs: task.spec.expectedOutputs, checks: task.spec.requiredChecks,
        attempts: allAttempts.filter(attempt => attempt.taskId === task.id).map(attempt => ({ id: attempt.id, status: attempt.status, generation: attempt.executionGeneration, number: attempt.attemptNumber })),
        lastGate: gates.filter(item => item.taskId === task.id).at(-1) ?? null,
      })));
    } else if (selected === 'sessions') {
      const store = new SqliteAgentStore(db), sessions = store.atomic(tx => tx.agentList('agent_sessions')), dispatches = store.atomic(tx => tx.agentList('agent_dispatches'));
      print(sessions.filter(session => session.projectId === projectId).map(session => ({
        id: session.id, creationKey: session.creationKey, status: session.status, workspaceAlias: session.workspaceAlias, externalSessionId: session.externalSessionId,
        dispatches: dispatches.filter(dispatch => dispatch.sessionId === session.id).map(dispatch => ({ id: dispatch.id, transportStatus: dispatch.transportStatus, result: dispatch.result?.status ?? null, operationId: dispatch.binding.operationId, attemptId: dispatch.binding.attemptId })),
      })));
    } else if (selected === 'costs') {
      const ledger = budget.ledger().filter(entry => entry.projectId === projectId), reservations = kernel.store.atomic(tx => tx.list('budget_reservations'));
      const egress = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.projectId === projectId && ['PROVIDER_EGRESS_REQUEST', 'PROVIDER_EGRESS_RESULT'].includes(record.evidenceType)));
      let inputTokens = 0, outputTokens = 0, cachedTokens = 0, settled = 0;
      for (const record of egress) {
        const inspected = evidence.inspect(record), usage = z.object({ usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), cachedTokens: z.number() }).optional() }).passthrough().safeParse(inspected.content);
        if (usage.success && usage.data.usage) { inputTokens += usage.data.usage.inputTokens; outputTokens += usage.data.usage.outputTokens; cachedTokens += usage.data.usage.cachedTokens; }
      }
      for (const entry of ledger) if (entry.kind === 'SETTLE') settled += entry.actualCost ?? 0;
      const operationIds = new Set(ledger.map(entry => entry.operationId));
      const operations = kernel.store.atomic(tx => tx.list('external_operations')).filter(operation => operationIds.has(operation.id));
      print({
        providerRequests: egress.filter(record => record.evidenceType === 'PROVIDER_EGRESS_REQUEST').length,
        providerResults: egress.filter(record => record.evidenceType === 'PROVIDER_EGRESS_RESULT').length,
        usage: { inputTokens, outputTokens, cachedTokens },
        ledger: { entries: ledger.length, settledUnits: settled, reserve: ledger.filter(entry => entry.kind === 'RESERVE').length, settle: ledger.filter(entry => entry.kind === 'SETTLE').length, unknown: ledger.filter(entry => entry.kind === 'UNKNOWN').length },
        reservations: reservations.filter(reservation => operationIds.has(reservation.operationId)).map(reservation => ({ id: reservation.id, operationId: reservation.operationId, status: reservation.status, amount: reservation.amount, actualCost: reservation.actualCost })),
        operations: operations.map(operation => ({ id: operation.id, type: operation.operationType, provider: operation.provider, status: operation.status, attemptId: operation.attemptId ?? null, projectId: operation.projectId ?? null })),
        pricingSource: 'LEDGER_ONLY_NO_PROVIDER_INVOICE_RECONCILIATION',
      });
    } else if (selected === 'actions') {
      print(humanActions.list(projectId));
    } else if (selected === 'resolve') {
      // Trusted operator resolution. It records the human decision and, only for
      // an authorized repair, makes the blocked Task legal to execute again.
      const views = humanActions.list(projectId).filter(view => view.status === 'OPEN');
      const taskKey = flag('task');
      const requestId = flag('request') ?? views.find(view => view.request.taskId !== null && tasks.find(task => task.id === view.request.taskId)?.spec.key === taskKey)?.request.requestId;
      if (!requestId) throw new Error('NIGHT_HUMAN_ACTION_NOT_FOUND: provide --request or --task with an open action');
      const decision = z.enum(['AUTHORIZE_REPAIR', 'REQUEST_REPLAN', 'REJECTED', 'ACKNOWLEDGED']).parse(flag('decision') ?? 'AUTHORIZE_REPAIR');
      const additionalRepairs = Number(flag('additional-repairs') ?? '1');
      const resolution = humanActions.resolve(requestId, { decision, actor, additionalRepairs, note: reason ?? `night-cli resolve ${decision}` }, `night-cli/resolve/${requestId}`);
      const request = humanActions.get(requestId);
      let resumedTaskId: string | null = null;
      if (resolution.decision === 'AUTHORIZE_REPAIR' && request?.taskId) {
        const task = core.getTask(request.taskId), taskVersion = core.getVersion(task.planVersionId);
        const taskPlan = core.getPlan(task.planId), taskRun = core.getRun(taskPlan.runId);
        if (taskPlan.activeVersionId === taskVersion.id && taskVersion.status === 'APPROVED' && taskVersion.approval?.contentHash === taskVersion.contentHash && taskRun.state === 'ACTIVE' && ['BLOCKED', 'FAILED'].includes(task.status)) {
          core.transition(task.id, task.rowVersion, 'READY', 'Human authorized one bounded retry after continuation stall', { quiescent: true, blockResolved: true, retryAuthorized: true }, `night-cli/resolve/${requestId}/resume`);
          resumedTaskId = task.id;
        }
      }
      print({ resolution, resumedTaskId });
    } else if (selected === 'retry') {
      // Trusted operator retry without an open Human Action. The Host still
      // enforces its configured Attempt/Repair limits after this transition.
      // --force-after-unknown permits a NEW Attempt when only an unpaid Agent
      // Dispatch prompt is UNKNOWN; the old Operation is never resent.
      const taskKey = flag('task');
      const task = tasks.find(item => item.spec.key === taskKey);
      if (!task) throw new Error('NIGHT_TASK_NOT_FOUND: provide --task with an approved Task key');
      if (task.status === 'READY') { print({ retriedTaskId: task.id, alreadyReady: true }); }
      else {
        const force = args.includes('--force-after-unknown');
        const head = kernel.store.atomic(tx => tx.list('execution_heads').find(item => item.taskId === task.id));
        if (head) {
          const unsettled = kernel.store.atomic(tx => tx.list('external_operations').filter(operation => operation.attemptId === head.attemptId && ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'UNKNOWN', 'RECONCILING', 'MANUAL_REVIEW'].includes(operation.status)));
          if (unsettled.length && !force) throw new Error(`NIGHT_RETRY_UNSETTLED: ${unsettled.map(operation => operation.status).join(',')}`);
          const paidUnknown = unsettled.filter(operation => operation.operationType !== 'AGENT_DISPATCH');
          if (paidUnknown.length && !args.includes('--acknowledge-unknown-cost'))
            throw new Error('NIGHT_RETRY_PAID_UNKNOWN: acknowledge the retained UNKNOWN cost before starting a new Attempt');
          if (paidUnknown.length) {
            const trigger = core.events(task.id).at(-1)?.id ?? task.id;
            const requestId = humanActions.requestId(projectId, task.id, trigger, 'UNKNOWN_PAID_OPERATION', 0);
            if (!humanActions.get(requestId))
              humanActions.request({
                requestId, projectId, planVersionId: task.planVersionId, taskId: task.id, attemptId: head.attemptId, triggerEventId: trigger,
                problem: `Paid provider operations remain UNKNOWN for ${task.spec.key}; they will not be resent`,
                facts: { operations: paidUnknown.map(operation => ({ id: operation.id, status: operation.status, provider: operation.provider, modelId: operation.modelId })) },
                attemptedActions: ['No automatic resend; provider outcome cannot be confirmed'], blockedReason: 'UNKNOWN_PAID_OPERATION',
                requiredDecision: 'ACKNOWLEDGE_UNKNOWN_COST', budgetImpact: 'UNKNOWN paid provider cost retained; no resend', evidenceReferences: [],
                options: [{ option: 'ACKNOWLEDGED', description: 'Keep the UNKNOWN cost and start a new Attempt with new requests' }],
              }, `auto/human-action/${requestId}`);
            humanActions.resolve(requestId, { decision: 'ACKNOWLEDGED', actor, note: reason ?? 'Unknown paid operation retained; no resend; start a new Attempt' }, `night-cli/unknown-cost/${requestId}/resolution`);
          }
          if (unsettled.length && force) {
            kernel.store.atomic(tx => {
              const attempt = tx.get('task_attempts', head.attemptId);
              if (['CREATED', 'PREPARING', 'DISPATCHING', 'RUNNING', 'REVIEW'].includes(attempt.status))
                attempts.moveIn(tx, attempt, 'FAILED', 'Unknown Agent Dispatch; no resend; human-authorized new Attempt');
            });
            const current = core.getTask(task.id);
            if (current.status !== 'BLOCKED')
              core.transition(current.id, current.rowVersion, 'BLOCKED', 'Unknown Agent Dispatch; no resend', { quiescent: true }, `night-cli/force-block/${task.id}/${current.rowVersion}`);
          }
          if (!unsettled.length) {
            // A stale CREATED/PREPARING Attempt with no external operation cannot
            // own a Session; terminate it so the next Attempt can be created.
            kernel.store.atomic(tx => {
              const attempt = tx.get('task_attempts', head.attemptId);
              if (['CREATED', 'PREPARING'].includes(attempt.status))
                attempts.moveIn(tx, attempt, 'CANCELLED', 'Stale Attempt cancelled before a human-authorized retry');
              else if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(attempt.status))
                attempts.moveIn(tx, attempt, 'FAILED', 'Stale Attempt terminated before a human-authorized retry');
            });
          }
        }
        let current = core.getTask(task.id);
        // The head Attempt may already be terminated while the Task row still says
        // DISPATCHING (for example after an Agent Dispatch was reconciled as
        // FAILED). A trusted retry makes that stale execution quiescent first.
        if (['DISPATCHING', 'RUNNING', 'REVIEW'].includes(current.status)) {
          core.transition(current.id, current.rowVersion, 'BLOCKED', 'Operator retry after a settled stale Attempt', { quiescent: true }, `night-cli/retry-block/${task.id}/${current.rowVersion}`);
          current = core.getTask(task.id);
        }
        if (!['BLOCKED', 'FAILED'].includes(current.status)) throw new Error(`NIGHT_RETRY_STATUS: task is ${current.status}`);
        const taskVersion = core.getVersion(current.planVersionId), taskPlan = core.getPlan(current.planId), taskRun = core.getRun(taskPlan.runId);
        if (taskPlan.activeVersionId !== taskVersion.id || taskVersion.status !== 'APPROVED' || taskVersion.approval?.contentHash !== taskVersion.contentHash || taskRun.state !== 'ACTIVE')
          throw new Error('NIGHT_RETRY_PLAN_INVALID: an approved active PlanVersion and active run are required');
        core.transition(current.id, current.rowVersion, 'READY', `Human authorized retry: ${reason ?? 'operator retry'}`, { quiescent: true, blockResolved: true, retryAuthorized: true }, `night-cli/retry/${task.id}/${current.rowVersion}`);
        print({ retriedTaskId: task.id, previousStatus: current.status, actor, forceAfterUnknown: force });
      }
    } else if (selected === 'cancel-prepared') {
      // A PREPARED Agent Dispatch proves dispatchCount=0 and no external identity:
      // cancelling it is the trusted convergence path for a never-sent operation.
      const taskKey = flag('task');
      const task = tasks.find(item => item.spec.key === taskKey);
      if (!task) throw new Error('NIGHT_TASK_NOT_FOUND: provide --task with an approved Task key');
      const attemptIds = new Set(kernel.store.atomic(tx => tx.list('task_attempts').filter(item => item.taskId === task.id).map(item => item.id)));
      const operations = kernel.store.atomic(tx => tx.list('external_operations').filter(operation => attemptIds.has(operation.attemptId ?? '') && operation.operationType === 'AGENT_DISPATCH' && operation.status === 'PREPARED'));
      const service = new OperationService(kernel, evidence, budget, []);
      const cancelled = operations.map(operation => service.cancelPrepared(operation.id, `night-cli/cancel-prepared/${operation.id}`).id);
      print({ task: task.spec.key, cancelled });
    } else if (selected === 'reconcile-agent') {
      // Trusted human reconciliation of an UNKNOWN Agent Dispatch. The Session
      // must already be CLOSED and the Worktree clean; the Operation becomes
      // FAILED and is never resent.
      const taskKey = flag('task');
      const task = tasks.find(item => item.spec.key === taskKey);
      if (!task) throw new Error('NIGHT_TASK_NOT_FOUND: provide --task with an approved Task key');
      const taskAttemptIds = new Set(kernel.store.atomic(tx => tx.list('task_attempts').filter(item => item.taskId === task.id).map(item => item.id)));
      const unknown = kernel.store.atomic(tx => tx.list('external_operations').filter(operation => taskAttemptIds.has(operation.attemptId ?? '') && operation.operationType === 'AGENT_DISPATCH' && operation.status === 'UNKNOWN').at(-1));
      if (!unknown) throw new Error('NIGHT_RECONCILE_NO_UNKNOWN_AGENT_DISPATCH');
      const agentStore = new SqliteAgentStore(db);
      const dispatch = agentStore.atomic(tx => tx.agentList('agent_dispatches').find(item => item.binding.operationId === unknown.id));
      const session = dispatch ? agentStore.atomic(tx => tx.agentGet('agent_sessions', dispatch.sessionId)) : null;
      if (!session || session.status !== 'CLOSED') throw new Error('NIGHT_RECONCILE_SESSION_NOT_CLOSED: Host restart must close the orphan Session first');
      const binding = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.taskId === task.id && record.evidenceType === 'WORKTREE_BINDING').at(-1));
      const worktreePath = binding ? (evidence.inspect(binding).content as { worktreePath?: string }).worktreePath : null;
      if (!worktreePath) throw new Error('NIGHT_RECONCILE_WORKTREE_UNKNOWN');
      const dirty = dirtyPaths(worktreePath);
      const preserve = args.includes('--preserve-worktree');
      if (dirty.length && !preserve) throw new Error(`NIGHT_RECONCILE_WORKTREE_DIRTY: ${dirty.join(',').slice(0, 200)}`);
      const preserved = dirty.length ? preservedChanges(worktreePath, task, dirty) : [];
      const proof = evidence.recorder('HUMAN_CONFIRMATION', actor).record({
        attemptId: unknown.attemptId, operationId: unknown.id, evidenceType: 'OPERATION_RECONCILIATION',
        content: {
          operationId: unknown.id, provider: unknown.provider, requestFingerprint: unknown.requestFingerprint, outcome: 'CONFIRMED_FAILED',
          detail: `Human confirmed the DSH prompt was lost (${reason ?? 'operator reconciliation'}); Session CLOSED; ${preserved.length ? `the real model changes were preserved for the next Attempt: ${preserved.map(item => `${item.path}@${item.sha256.slice(0, 12)}`).join(', ')}` : 'Worktree clean'}; no resend`,
          ...(preserved.length ? { preservedPaths: preserved } : {}),
        },
      }, `night-cli/reconcile-agent/${unknown.id}`);
      const reconciled = new OperationService(kernel, evidence, budget, []).resolveManual(unknown.id, proof.id, `night-cli/reconcile-agent/${unknown.id}/resolve`);
      print({ operationId: unknown.id, previousStatus: unknown.status, status: reconciled.status, session: session.status, worktree: worktreePath, preserved, evidenceId: proof.id });
    } else if (selected === 'release-fence') {
      // Trusted human release of a QUARANTINED writer fence after the unknown
      // Agent Dispatch was reconciled and the Session closed. Paid UNKNOWN
      // model costs are not writer holds and are intentionally not released.
      const taskKey = flag('task');
      const task = tasks.find(item => item.spec.key === taskKey);
      if (!task) throw new Error('NIGHT_TASK_NOT_FOUND: provide --task with an approved Task key');
      const taskAttemptIds = new Set(kernel.store.atomic(tx => tx.list('task_attempts').filter(item => item.taskId === task.id).map(item => item.id)));
      const blocking = kernel.store.atomic(tx => tx.list('external_operations').filter(operation => taskAttemptIds.has(operation.attemptId ?? '') && operation.operationType === 'AGENT_DISPATCH' && ['DISPATCHING', 'ACKNOWLEDGED', 'RUNNING', 'UNKNOWN', 'RECONCILING', 'MANUAL_REVIEW'].includes(operation.status)));
      if (blocking.length) throw new Error(`NIGHT_FENCE_UNRESOLVED_AGENT_DISPATCH: ${blocking.map(operation => `${operation.id}:${operation.status}`).join(',')}`);
      const agentStore = new SqliteAgentStore(db);
      for (const attemptId of taskAttemptIds) {
        const session = agentStore.atomic(tx => tx.agentList('agent_sessions').find(item => item.creationKey === `auto/builder-session/${attemptId}`));
        if (session && session.status !== 'CLOSED') throw new Error(`NIGHT_FENCE_SESSION_NOT_CLOSED: ${session.id}`);
      }
      const binding = kernel.store.atomic(tx => tx.list('evidence_records').filter(record => record.taskId === task.id && record.evidenceType === 'WORKTREE_BINDING').at(-1));
      const worktreePath = binding ? (evidence.inspect(binding).content as { worktreePath?: string }).worktreePath : null;
      if (!worktreePath) throw new Error('NIGHT_FENCE_WORKTREE_UNKNOWN');
      const dirty = dirtyPaths(worktreePath);
      const preserve = args.includes('--preserve-worktree');
      if (dirty.length && !preserve) throw new Error(`NIGHT_FENCE_WORKTREE_DIRTY: ${dirty.join(',').slice(0, 200)}`);
      const preserved = dirty.length ? preservedChanges(worktreePath, task, dirty) : [];
      const rows = (db.prepare("SELECT identity,owner,generation,state FROM workspace_fences WHERE state='QUARANTINED'").all() as { identity: string; owner: string; generation: number; state: string }[])
        .filter(row => [...taskAttemptIds].some(attemptId => row.owner.includes(attemptId)));
      const now = runtime.now();
      for (const row of rows) {
        db.prepare("UPDATE workspace_fences SET state='RELEASED',updated_at=? WHERE identity=? AND owner=? AND generation=? AND state='QUARANTINED'").run(now, row.identity, row.owner, row.generation);
        security.audit('fence-recovery', projectId, { identity: row.identity, owner: row.owner, generation: row.generation, actor, reason, preservedPaths: preserved }, 'WORKSPACE_FENCE_RECOVERED');
      }
      print({ task: task.spec.key, worktree: worktreePath, preserved, released: rows.map(row => ({ identity: row.identity, owner: row.owner })), actor });
    } else if (selected === 'release-integration-fence') {
      // A formal-acceptance proof holds the integration worktree. A crashed
      // process can leave that hold QUARANTINED; release it only when the
      // integration worktree is clean, so the next formal pass can run.
      const includeHeld = args.includes('--include-held');
      const rows = (db.prepare(`SELECT identity,owner,generation FROM workspace_fences WHERE state IN (${includeHeld ? "'QUARANTINED','HELD'" : "'QUARANTINED'"}) AND owner LIKE 'fake-acceptance/%'`).all() as { identity: string; owner: string; generation: number }[]);
      const released: { identity: string; owner: string }[] = [];
      for (const row of rows) {
        const dirty = dirtyPaths(row.identity);
        if (dirty.length) throw new Error(`NIGHT_INTEGRATION_FENCE_DIRTY: ${dirty.join(',')}`);
        db.prepare("UPDATE workspace_fences SET state='RELEASED',updated_at=? WHERE identity=? AND owner=? AND generation=? AND state IN ('QUARANTINED','HELD')").run(runtime.now(), row.identity, row.owner, row.generation);
        security.audit('fence-recovery', projectId, { identity: row.identity, owner: row.owner, generation: row.generation, actor, reason }, 'WORKSPACE_FENCE_RECOVERED');
        released.push({ identity: row.identity, owner: row.owner });
      }
      print({ released, actor });
    } else if (selected === 'report') {
      if (!plan) throw new Error('NIGHT_PLAN_REQUIRED');
      const service = new CostReportService({ core, kernel, evidence, budget, humanActions, cost: null });
      const report = service.report({ projectId, planId: plan.id });
      print({ json: report.json, markdown: report.markdown, host: readStatus() });
    } else {
      if (selected === 'resume' && plan) {
        const active = plan.activeVersionId ? core.getVersion(plan.activeVersionId) : null;
        if (!active || active.status !== 'APPROVED' || active.approval?.contentHash !== active.contentHash)
          throw new Error('NIGHT_RESUME_PLAN_INVALID: an approved active PlanVersion is required');
      }
      const action = selected === 'pause' ? 'PAUSE_REQUESTED' as const : selected === 'stop' ? 'STOP_REQUESTED' as const : 'RESUMED' as const;
      const record = security.requestHostControl(projectId, action, actor, reason ?? `night-cli ${selected}`);
      print({ requested: action, control: record, projectId });
    }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  finally { db.close(); }
}
