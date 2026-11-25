import { z } from 'zod';
import { ensure } from '../domain/errors.js';
import { validateSnapshot, dependenciesSatisfied, predecessors } from '../domain/task/dag.js';
import { eventForStatus, transitionTask } from '../domain/task/state-machine.js';
import { diffPlans } from '../domain/plan/diff.js';
import { DependencySchema, DomainEventSchema, Hash, Id, Key, MilestoneSchema, PlanSchema, PlanVersionSchema, ProjectSchema,
  ProofSchema, Revision, RunSchema, SubmissionSchema, TaskSchema, TaskStatus, Text, TransitionSchema,
  type DomainEvent, type PlanVersion, type Task, type TaskDependency, type TransitionProof } from '../domain/models.js';
import type { Repositories, Runtime, UnitOfWork } from '../ports/unit-of-work.js';

export class Core {
  databaseBinding(){return this.uow.databaseBinding?.();}
  constructor(private readonly uow: UnitOfWork, private readonly runtime: Runtime, private readonly cause?: DomainEvent) {}

  private command<T>(kind: string, key: string, input: unknown, schema: z.ZodType<T>, execute: (r: Repositories) => T): T {
    Text.parse(key);
    const fingerprint = this.runtime.hash({ kind, input });
    return this.uow.transaction(r => {
      const prior = r.receipts.get(key);
      if (prior) {
        ensure(prior.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Key was used for a different command or payload');
        return schema.parse(prior.result);
      }
      const result = schema.parse(execute(r));
      r.receipts.insert({ key, fingerprint, result }); return result;
    });
  }
  private meta() { const now = this.runtime.now(); return { id: this.runtime.id(), createdAt: now, updatedAt: now, rowVersion: 1 }; }
  private emit(r: Repositories, key: string, eventType: string, aggregateType: DomainEvent['aggregateType'], aggregateId: string,
    projectId: string, runId: string | null, planVersionId: string | null, payload: DomainEvent['payload']): DomainEvent {
    const now = this.runtime.now();
    const e = DomainEventSchema.parse({ id: this.runtime.id(), eventType, aggregateType, aggregateId, projectId, runId, planVersionId,
      aggregateSequence: r.events.nextSequence(aggregateId), payload, occurredAt: now, recordedAt: now,
      idempotencyKey: `${key}/${aggregateId}/${eventType}`, schemaVersion: 1, producerId: 'agentflow-core', correlationId: this.cause?.correlationId ?? key, causationId: this.cause?.id ?? null });
    r.events.append(e); return e;
  }
  createProject(input: { name: string; repositoryPath: string }, key: string) {
    const p = z.strictObject({ name: Text, repositoryPath: Text }).parse(input);
    return this.command('createProject', key, p, ProjectSchema, r => {
      const entity = ProjectSchema.parse({ ...this.meta(), ...p }); r.projects.insert(entity);
      this.emit(r, key, 'project.created', 'project', entity.id, entity.id, null, null, { kind: 'created', entityId: entity.id }); return entity;
    });
  }
  createPlan(projectId: string, name: string, key: string) {
    const input = z.strictObject({ projectId: Id, name: Text }).parse({ projectId, name });
    return this.command('createPlan', key, input, PlanSchema, r => {
      r.projects.get(input.projectId);
      const run = RunSchema.parse({ ...this.meta(), projectId: input.projectId, state: 'DRAFT', epoch: 0 }); r.runs.insert(run);
      const plan = PlanSchema.parse({ ...this.meta(), projectId: input.projectId, runId: run.id, name: input.name, activeVersionId: null }); r.plans.insert(plan);
      this.emit(r, key, 'plan.created', 'plan', plan.id, plan.projectId, run.id, null, { kind: 'created', entityId: plan.id }); return plan;
    });
  }
  createVersion(planId: string, parentVersionId: string | null, snapshot: unknown, key: string) {
    const input = { planId: Id.parse(planId), parentVersionId: Id.nullable().parse(parentVersionId), snapshot: validateSnapshot(snapshot) };
    return this.command('createVersion', key, input, PlanVersionSchema, r => {
      const plan = r.plans.get(input.planId);
      const versions = r.versions.list().filter(v => v.planId === plan.id).sort((a, b) => a.version - b.version);
      const latest = versions.at(-1);
      ensure(input.parentVersionId === (latest?.id ?? null), 'INVALID_PARENT', 'New version must extend the latest historical version');
      const entity = PlanVersionSchema.parse({ ...this.meta(), planId: plan.id, version: (latest?.version ?? 0) + 1,
        parentVersionId: input.parentVersionId, snapshot: input.snapshot, contentHash: this.runtime.hash(input.snapshot), status: 'DRAFT', approval: null });
      r.versions.insert(entity);
      for (const spec of entity.snapshot.tasks) {
        const task = TaskSchema.parse({ ...this.meta(), projectId: plan.projectId, runId: plan.runId, planId: plan.id,
          planVersionId: entity.id, taskRevision: entity.version, spec, specHash: this.runtime.hash(spec), status: 'PENDING',
          execution: null, quiescent: true, submission: null, acceptanceId: null, reason: null });
        r.tasks.insert(task);
        this.emit(r, key, 'task.created', 'task', task.id, plan.projectId, plan.runId, entity.id, { kind: 'created', entityId: task.id });
      }
      for (const spec of entity.snapshot.milestones) r.milestones.insert(MilestoneSchema.parse({ ...this.meta(), planVersionId: entity.id, spec, status: 'PENDING', snapshotDigest: null, reviewEvidenceId: null }));
      r.replaceDependencies(entity);
      this.emit(r, key, 'plan.version_created', 'plan_version', entity.id, plan.projectId, plan.runId, entity.id, { kind: 'version', versionId: entity.id, contentHash: entity.contentHash }); return entity;
    });
  }
  changeDependency(versionId: string, expectedRowVersion: number, edge: TaskDependency, action: 'add' | 'remove', key: string) {
    const input = { versionId: Id.parse(versionId), expectedRowVersion: Revision.parse(expectedRowVersion), edge: DependencySchema.parse(edge), action: z.enum(['add', 'remove']).parse(action) };
    return this.command('changeDependency', key, input, PlanVersionSchema, r => {
      const v = r.versions.get(input.versionId); ensure(v.status === 'DRAFT', 'IMMUTABLE_PLAN', 'Only draft dependency graphs may change');
      ensure(v.rowVersion === input.expectedRowVersion, 'CONFLICT', 'Draft revision changed');
      const exists = v.snapshot.dependencies.some(e => e.predecessor === input.edge.predecessor && e.successor === input.edge.successor);
      ensure(action === 'add' ? !exists : exists, action === 'add' ? 'DUPLICATE_DEPENDENCY' : 'MISSING_DEPENDENCY', 'Dependency edit is invalid');
      const dependencies = action === 'add' ? [...v.snapshot.dependencies, input.edge] : v.snapshot.dependencies.filter(e => e.predecessor !== input.edge.predecessor || e.successor !== input.edge.successor);
      const snapshot = validateSnapshot({ ...v.snapshot, dependencies });
      const next = PlanVersionSchema.parse({ ...v, snapshot, contentHash: this.runtime.hash(snapshot), updatedAt: this.runtime.now(), rowVersion: v.rowVersion + 1 });
      r.versions.replace(next, v.rowVersion); r.replaceDependencies(next);
      const p = r.plans.get(v.planId); this.emit(r, key, 'plan.draft_changed', 'plan_version', v.id, p.projectId, p.runId, v.id, { kind: 'version', versionId: v.id, contentHash: next.contentHash }); return next;
    });
  }
  approveVersion(versionId: string, expectedRowVersion: number, contentHash: string, actor: string, key: string) {
    const input = z.strictObject({ versionId: Id, expectedRowVersion: Revision, contentHash: Hash, actor: Text }).parse({ versionId, expectedRowVersion, contentHash, actor });
    return this.command('approveVersion', key, input, PlanVersionSchema, r => {
      const v = r.versions.get(input.versionId);
      ensure(v.status === 'DRAFT' && v.rowVersion === input.expectedRowVersion, 'IMMUTABLE_PLAN', 'Version is frozen or stale');
      ensure(v.contentHash === input.contentHash && this.runtime.hash(validateSnapshot(v.snapshot)) === input.contentHash, 'HASH_MISMATCH', 'Approval must bind the exact graph');
      const next = PlanVersionSchema.parse({ ...v, status: 'APPROVED', rowVersion: v.rowVersion + 1, updatedAt: this.runtime.now(),
        approval: { id: this.runtime.id(), actor: input.actor, contentHash: input.contentHash, approvedAt: this.runtime.now() } });
      r.versions.replace(next, v.rowVersion);
      const p = r.plans.get(v.planId); this.emit(r, key, 'plan.approved', 'plan_version', v.id, p.projectId, p.runId, v.id, { kind: 'version', versionId: v.id, contentHash: v.contentHash }); return next;
    });
  }
  activateVersion(versionId: string, expectedActiveVersionId: string | null, key: string) {
    const input = { versionId: Id.parse(versionId), expectedActiveVersionId: Id.nullable().parse(expectedActiveVersionId) };
    return this.command('activateVersion', key, input, PlanSchema, r => {
      const v = r.versions.get(input.versionId), p = r.plans.get(v.planId), run = r.runs.get(p.runId);
      ensure(v.status === 'APPROVED' && v.approval?.contentHash === v.contentHash, 'APPROVAL_REQUIRED', 'Only an approved version can be activated');
      ensure(p.activeVersionId === input.expectedActiveVersionId, 'CONFLICT', 'Active pointer changed');
      if (p.activeVersionId) ensure(v.version > r.versions.get(p.activeVersionId).version, 'VERSION_REGRESSION', 'Activation must advance version history');
      const oldTasks = r.tasks.list().filter(t => t.planVersionId === p.activeVersionId);
      ensure(oldTasks.every(t => t.quiescent && !['DISPATCHING', 'RUNNING', 'REVIEW'].includes(t.status)), 'EXECUTION_MIGRATION_REQUIRED', 'Active executions must be settled before switching');
      for (const t of oldTasks.filter(t => !['COMPLETED', 'CANCELLED'].includes(t.status))) this.applyTransition(r, t, 'CANCELLED', 'Superseded plan version', { quiescent: true }, key);
      const next = PlanSchema.parse({ ...p, activeVersionId: v.id, rowVersion: p.rowVersion + 1, updatedAt: this.runtime.now() });
      r.plans.replace(next, p.rowVersion);
      r.runs.replace(RunSchema.parse({ ...run, state: 'ACTIVE', epoch: run.epoch + 1, rowVersion: run.rowVersion + 1, updatedAt: this.runtime.now() }), run.rowVersion);
      this.emit(r, key, 'plan.changed', 'plan', p.id, p.projectId, p.runId, v.id, { kind: 'activation', previousVersionId: p.activeVersionId, versionId: v.id, epoch: run.epoch + 1 }); return next;
    });
  }
  private applyTransition(r: Repositories, task: Task, to: TaskStatus, reason: string, proof: TransitionProof, key: string): Task {
    const p = r.plans.get(task.planId), v = r.versions.get(task.planVersionId), run = r.runs.get(task.runId);
    const tasks = r.tasks.list().filter(t => t.planVersionId === v.id);
    const next = transitionTask(task, to, reason, proof, { active: p.activeVersionId === v.id && v.status === 'APPROVED' && run.state === 'ACTIVE',
      dependenciesSatisfied: dependenciesSatisfied(task, tasks, v.snapshot.dependencies), epoch: run.epoch, now: this.runtime.now() });
    if (to === 'COMPLETED' && proof.acceptance) r.acceptances.insert(proof.acceptance);
    const event = this.emit(r, key, eventForStatus(to), 'task', task.id, task.projectId, task.runId, task.planVersionId,
      { kind: 'transition', taskId: task.id, from: task.status, to, taskRowVersion: next.rowVersion, reason });
    r.transitions.insert(TransitionSchema.parse({ ...this.meta(), taskId: task.id, from: task.status, to, eventId: event.id, reason, taskRowVersion: next.rowVersion }));
    r.tasks.replace(next, task.rowVersion); return next;
  }
  transition(taskId: string, expectedRowVersion: number, to: TaskStatus, reason: string, proof: TransitionProof, key: string) {
    const input = z.strictObject({ taskId: Id, expectedRowVersion: Revision, to: TaskStatus, reason: Text, proof: ProofSchema }).parse({ taskId, expectedRowVersion, to, reason, proof });
    return this.command('transition', key, input, TaskSchema, r => {
      const t = r.tasks.get(input.taskId); ensure(t.rowVersion === input.expectedRowVersion, 'CONFLICT', 'Task changed');
      return this.applyTransition(r, t, input.to, input.reason, input.proof, key);
    });
  }
  pauseForRuntimeSecurity(projectId:string,key:string) {
    Id.parse(projectId);
    return this.command('security-pause',key,{projectId},z.array(TaskSchema),r=>r.tasks.list()
      .filter(t=>t.projectId===projectId&&['PENDING','READY','DISPATCHING','RUNNING','REVIEW','BLOCKED'].includes(t.status))
      .map(t=>this.applyTransition(r,t,'PAUSED','Runtime security assessment requires review',{},key)));
  }
  runtimeHealthWorkQueued(projectId:string,jobId:string,key:string){
    Id.parse(projectId);Id.parse(jobId);
    return this.command('runtime-health-queued',key,{projectId,jobId},Id,r=>{
      r.projects.get(projectId);
      this.emit(r,key,'RUNTIME_HEALTH_WORK_READY','project',projectId,projectId,null,null,{kind:'execution',entityId:jobId,entityType:'runtime-health-job',status:'PENDING',detail:'Durable health work queued'});
      return jobId;
    });
  }
  recordSubmission(taskId: string, expectedRowVersion: number, submission: unknown, key: string) {
    const input = { taskId: Id.parse(taskId), expectedRowVersion: Revision.parse(expectedRowVersion), submission: SubmissionSchema.parse(submission) };
    return this.command('recordSubmission', key, input, TaskSchema, r => {
      const t = r.tasks.get(input.taskId), p = r.plans.get(t.planId), run = r.runs.get(t.runId);
      ensure(t.rowVersion === input.expectedRowVersion, 'CONFLICT', 'Task changed');
      ensure(t.status === 'REVIEW' && p.activeVersionId === t.planVersionId && run.state === 'ACTIVE' && t.execution?.epoch === run.epoch && t.execution.leaseExpiresAt > this.runtime.now(), 'STALE_EXECUTION', 'Submission requires current task review and valid lease');
      const next = TaskSchema.parse({ ...t, submission: input.submission, updatedAt: this.runtime.now(), rowVersion: t.rowVersion + 1 });
      r.tasks.replace(next, t.rowVersion); this.emit(r, key, 'task.submission_recorded', 'task', t.id, t.projectId, t.runId, t.planVersionId, { kind: 'submission', taskId: t.id, snapshotDigest: input.submission.snapshotDigest }); return next;
    });
  }
  refreshReadiness(versionId: string, key: string) {
    const input = { versionId: Id.parse(versionId) };
    return this.command('refreshReadiness', key, input, z.array(TaskSchema), r => {
      const v = r.versions.get(input.versionId), p = r.plans.get(v.planId), run = r.runs.get(p.runId);
      ensure(p.activeVersionId === v.id && run.state === 'ACTIVE', 'INACTIVE_PLAN', 'Cannot refresh an inactive plan');
      const tasks = r.tasks.list().filter(t => t.planVersionId === v.id);
      // An integration-gated Task is released only by the explicit durable
      // integration acceptance path below, never by generic predecessor readiness.
      return tasks.filter(t => t.status === 'PENDING' && !t.spec.integrationGate && dependenciesSatisfied(t, tasks, v.snapshot.dependencies))
        .map(t => this.applyTransition(r, t, 'READY', 'Dependencies satisfied', {}, key));
    });
  }
  acceptMilestone(milestoneId: string, snapshotDigest: string, reviewEvidenceId: string, key: string) {
    const input = z.strictObject({ milestoneId: Id, snapshotDigest: Hash, reviewEvidenceId: Id }).parse({ milestoneId, snapshotDigest, reviewEvidenceId });
    return this.command('acceptMilestone', key, input, MilestoneSchema, r => {
      const m = r.milestones.get(input.milestoneId), v = r.versions.get(m.planVersionId), p = r.plans.get(v.planId);
      ensure(p.activeVersionId === v.id && m.status === 'PENDING', 'INVALID_MILESTONE', 'Milestone must be pending in current plan');
      const tasks = r.tasks.list().filter(t => t.planVersionId === v.id && m.spec.taskKeys.includes(t.spec.key)).sort((a, b) => a.spec.key.localeCompare(b.spec.key));
      ensure(tasks.length === m.spec.taskKeys.length && tasks.every(t => t.status === 'COMPLETED'), 'MILESTONE_NOT_READY', 'All milestone tasks must pass task acceptance');
      ensure(this.runtime.hash(tasks.map(t => ({ taskId: t.id, snapshotDigest: t.submission?.snapshotDigest ?? null }))) === input.snapshotDigest, 'HASH_MISMATCH', 'Milestone snapshot does not match accepted artifacts');
      const next = MilestoneSchema.parse({ ...m, status: 'ACCEPTED', snapshotDigest: input.snapshotDigest, reviewEvidenceId: input.reviewEvidenceId, updatedAt: this.runtime.now(), rowVersion: m.rowVersion + 1 });
      r.milestones.replace(next, m.rowVersion); this.emit(r, key, 'milestone.accepted', 'milestone', m.id, p.projectId, p.runId, v.id, { kind: 'milestone', milestoneId: m.id, snapshotDigest: input.snapshotDigest, reviewEvidenceId: input.reviewEvidenceId }); return next;
    });
  }
  refreshFromEvent(event: DomainEvent, key: string) {
    const source = DomainEventSchema.parse(event);
    return this.command('refreshFromEvent', key, { eventId: source.id }, z.array(TaskSchema), r => {
      if (!source.planVersionId || !['task.completed', 'plan.changed'].includes(source.eventType)) return [];
      const v = r.versions.get(source.planVersionId), p = r.plans.get(v.planId), run = r.runs.get(p.runId);
      if (p.activeVersionId !== v.id || run.state !== 'ACTIVE') return [];
      let keys: Set<string> | undefined;
      if (source.eventType === 'task.completed') {
        const completed = r.tasks.get(source.aggregateId);
        if (completed.status !== 'COMPLETED' || completed.planVersionId !== v.id) return [];
        keys = new Set(v.snapshot.dependencies.filter(e => e.predecessor === completed.spec.key).map(e => e.successor));
      }
      const tasks = r.tasks.list().filter(t => t.planVersionId === v.id);
      return tasks.filter(t => t.status === 'PENDING' && !t.spec.integrationGate && (!keys || keys.has(t.spec.key)) && dependenciesSatisfied(t, tasks, v.snapshot.dependencies))
        .map(t => this.applyTransition(r, t, 'READY', 'Event-driven dependencies satisfied', {}, key));
    });
  }
  /** Releases only tasks whose approved spec names this integration gate. The
   * caller must have committed a current integration acceptance; this command
   * re-checks the active plan and all ordinary task dependencies. */
  releaseIntegrationTasks(versionId: string, gate: string, key: string) {
    const input = { versionId: Id.parse(versionId), gate: Key.parse(gate) };
    return this.command('releaseIntegrationTasks', key, input, z.array(TaskSchema), r => {
      const v = r.versions.get(input.versionId), p = r.plans.get(v.planId), run = r.runs.get(p.runId);
      ensure(p.activeVersionId === v.id && v.status === 'APPROVED' && v.approval?.contentHash === v.contentHash && this.runtime.hash(v.snapshot) === v.contentHash && run.state === 'ACTIVE', 'INACTIVE_PLAN', 'Current approved active plan required');
      const tasks = r.tasks.list().filter(t => t.planVersionId === v.id);
      return tasks.filter(t => t.status === 'PENDING' && t.spec.integrationGate === input.gate && dependenciesSatisfied(t, tasks, v.snapshot.dependencies))
        .map(t => this.applyTransition(r, t, 'READY', `Integration ${input.gate} accepted`, {}, key));
    });
  }
  getProject(id: string) { return this.uow.transaction(r => r.projects.get(Id.parse(id))); }
  enqueueHandoffDelivery(source: DomainEvent, key: string): DomainEvent {
    ensure(this.cause?.id === source.id && source.eventType === 'handoff.requested' && source.payload.kind === 'external' && source.payload.producer === 'handoff-service', 'INVALID_HANDOFF_EVENT', 'Handoff must pass the durable event consumer');
    const body = source.payload.body;
    z.object({ handoff_id: Id }).parse(body);
    return this.command('enqueueHandoffDelivery', key, { sourceId: source.id, body }, DomainEventSchema, r => {
      ensure(r.events.list(source.aggregateId).some(e => e.id === source.id), 'INVALID_HANDOFF_EVENT', 'Handoff event is not durable');
      const task = r.tasks.get(source.aggregateId);
      ensure(task.projectId === source.projectId && task.planVersionId === source.planVersionId, 'INVALID_HANDOFF_EVENT', 'Handoff scope mismatch');
      return this.emit(r, key, 'handoff.ready', 'task', task.id, task.projectId, task.runId, task.planVersionId, { kind: 'external', producer: 'handoff-service', messageId: source.id, body });
    });
  }
  enqueueAgentObservation(source: DomainEvent, key: string): DomainEvent {
    ensure(this.cause?.id === source.id && source.eventType === 'agent.normalized' && source.payload.kind === 'external' && source.payload.producer === 'agent-adapter', 'INVALID_AGENT_EVENT', 'Agent observation must pass the event consumer');
    const body = z.strictObject({ receiptId: Id, dispatchId: Id }).parse(source.payload.body);
    return this.command('enqueueAgentObservation', key, { sourceId: source.id, body }, DomainEventSchema, r => {
      ensure(r.events.list(source.aggregateId).some(e => e.id === source.id), 'INVALID_AGENT_EVENT', 'Agent source event is not durable');
      const task = r.tasks.get(source.aggregateId);
      return this.emit(r, key, 'agent.observation_ready', 'task', task.id, task.projectId, task.runId, task.planVersionId, { kind: 'external', producer: 'agent-adapter', messageId: source.id, body });
    });
  }
  getPlan(id: string) { return this.uow.transaction(r => r.plans.get(Id.parse(id))); }
  getRun(id: string) { return this.uow.transaction(r => r.runs.get(Id.parse(id))); }
  getVersion(id: string) { return this.uow.transaction(r => r.versions.get(Id.parse(id))); }
  getTask(id: string) { return this.uow.transaction(r => r.tasks.get(Id.parse(id))); }
  history(planId: string): readonly PlanVersion[] { return this.uow.transaction(r => r.versions.list().filter(v => v.planId === Id.parse(planId))); }
  currentVersion(planId: string) { return this.uow.transaction(r => { const p = r.plans.get(Id.parse(planId)); return p.activeVersionId ? r.versions.get(p.activeVersionId) : null; }); }
  tasks(versionId: string) { return this.uow.transaction(r => r.tasks.list().filter(t => t.planVersionId === Id.parse(versionId))); }
  milestones(versionId: string) { return this.uow.transaction(r => r.milestones.list().filter(m => m.planVersionId === Id.parse(versionId))); }
  events(aggregateId?: string) { if (aggregateId !== undefined) Id.parse(aggregateId); return this.uow.transaction(r => r.events.list(aggregateId)); }
  taskHistory(taskId: string) { Id.parse(taskId); return this.uow.transaction(r => r.transitions.list().filter(t => t.taskId === taskId)); }
  predecessors(taskId: string) { return this.uow.transaction(r => { const t = r.tasks.get(Id.parse(taskId)), v = r.versions.get(t.planVersionId); return predecessors(t.spec.key, v.snapshot.dependencies); }); }
  executable(planId: string) { return this.uow.transaction(r => { const p = r.plans.get(Id.parse(planId)), run = r.runs.get(p.runId);
    if (!p.activeVersionId || run.state !== 'ACTIVE') return [];
    return r.tasks.list().filter(t => t.planVersionId === p.activeVersionId && t.status === 'READY'); }); }
  diff(beforeId: string, afterId: string) { return this.uow.transaction(r => diffPlans(r.versions.get(Id.parse(beforeId)).snapshot, r.versions.get(Id.parse(afterId)).snapshot)); }
  dependency(versionId: string, predecessor: string, successor: string): TaskDependency { Id.parse(versionId); return DependencySchema.parse({ predecessor: Key.parse(predecessor), successor: Key.parse(successor), kind: 'task_completed' }); }
}
