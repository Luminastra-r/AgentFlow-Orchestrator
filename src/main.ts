import { RuntimeSecurity,runtimeSecurityConsumer } from './index.js';
import { z } from 'zod';
import { ModelReconciliation, ModelUsageSchema } from './index.js';
import { SqliteModelJournal, parseModelConfig } from './index.js';
import { resolve, dirname } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Core, openDatabase, migrate, SqliteUnitOfWork, runtime, ConsumerRegistry, taskDependencyReadiness, SqliteEventStore,
  EventEngine, EventWorker, notificationsFor, TimerSpecSchema, Text, Id, ExecutionKernel, SqliteExecutionStore,
  LocalEvidenceFiles, EvidenceService, AttemptService, BudgetService, OperationService, ExecutionGate, SqliteAgentStore, agentObservationConsumer } from './index.js';

const [command, databasePath, ...args] = process.argv.slice(2);
const executionCommands=['task-attempts','operations','unknown-operations','evidence','evidence-verify','budgets','budget-balance','budget-ledger','unsettled-costs','incidents','incident','incident-export','execution-recover'];
const modelCommands=['model-observations','model-adjustments','model-adjust','model-confirm-usage','model-usage-conflicts','model-providers','model-profiles','model-routes','model-prices','model-calls','model-usage','model-costs','model-unknown','model-reservations','model-failures'];
const agentCommands=['agent-profiles','agent-sessions','agent-dispatches','agent-cancellations','agent-events'];
const commands = ['init', 'events', 'pending', 'status', 'deliveries', 'consumers', 'dead', 'timers', 'due', 'attempts', 'replay', 'replay-timer', 'worker', 'worker-stop', 'timer-create', 'timer-cancel', 'timer-reschedule',...executionCommands,...agentCommands,...modelCommands];
if (!databasePath || !command || !commands.includes(command)) {
  console.log(`Usage: npm start -- <${commands.join('|')}> <database-path> [arguments]`);
  process.exitCode = 1;
} else {
  const path = resolve(databasePath);
  mkdirSync(dirname(path), { recursive: true });
  const db = openDatabase(path);
  try {
    migrate(db);
    const core = new Core(new SqliteUnitOfWork(db), runtime), registry = new ConsumerRegistry(); registry.register(taskDependencyReadiness);
    registry.register(agentObservationConsumer);
    const security=new RuntimeSecurity(db);registry.register(runtimeSecurityConsumer(projectId=>!security.check(projectId,'WORKER_PAUSE').allowed));
    const executionStore=new SqliteExecutionStore(db),kernel=new ExecutionKernel(executionStore,runtime);
    const evidence=new EvidenceService(kernel,new LocalEvidenceFiles(resolve(`${path}.evidence`))),attempts=new AttemptService(kernel,evidence),budget=new BudgetService(kernel,evidence);
    // Production composition intentionally registers no real provider/agent.
    const operations=new OperationService(kernel,evidence,budget,[]),gate=new ExecutionGate(kernel,evidence,attempts);
    const engine = new EventEngine(new SqliteEventStore(db), registry, runtime,Math.random,32,()=>{operations.recover();});
    const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2));
    const arg = (index: number): string => Text.parse(args[index]);
    if(modelCommands.includes(command)){
      if(command==='model-adjustments')print(executionStore.atomic(tx=>tx.list('budget_adjustments')));
      else if(command==='model-observations')print(executionStore.atomic(tx=>tx.list('model_observations')));
      else if(command==='model-usage-conflicts')print(executionStore.atomic(tx=>tx.list('model_usage_conflicts')));
      else if(command==='model-confirm-usage'){
        const input=z.strictObject({operationId:Id,actor:Text,usage:ModelUsageSchema,key:Text}).parse(JSON.parse(readFileSync(resolve(arg(0)),'utf8')));
        print(new ModelReconciliation(kernel,evidence,budget,operations,[]).applyUsage(input.operationId,input.usage,input.key,'HUMAN_CONFIRMATION'));
      }else if(command==='model-adjust'){
        const input=z.strictObject({reservationId:Id,expectedCost:z.number().int().nonnegative().safe(),actualCost:z.number().int().nonnegative().safe(),actor:Text,reason:Text,key:Text}).parse(JSON.parse(readFileSync(resolve(arg(0)),'utf8')));
        const r=executionStore.atomic(tx=>tx.get('budget_reservations',input.reservationId)),op=operations.get(r.operationId);
        const proof=evidence.recorder('HUMAN_CONFIRMATION',input.actor).record({...(op.attemptId!==undefined?{attemptId:op.attemptId}:{projectId:op.projectId!}),operationId:op.id,evidenceType:'BUDGET_ADJUSTMENT',content:{reservationId:r.id,actualCost:input.actualCost,currency:r.currency,reason:input.reason}},input.key+'/proof');
        print(budget.adjust(r.id,input.expectedCost,input.actualCost,proof.id,input.reason,input.key));
      }else

      if(['model-providers','model-profiles','model-routes'].includes(command)){
        const config=parseModelConfig(JSON.parse(readFileSync(resolve(arg(0)),'utf8')) as unknown);
        print(command==='model-providers'?config.providers:command==='model-profiles'?config.profiles:config.routes);
      }else{
        const calls=new SqliteModelJournal(db).list(),ops=operations.list();
        print(command==='model-prices'?executionStore.atomic(tx=>tx.list('pricing_snapshots')):
          command==='model-costs'?budget.ledger().filter(l=>calls.some(c=>c.operation_id===l.operationId)):
          command==='model-reservations'?budget.unresolved().filter(r=>calls.some(c=>c.operation_id===r.operationId)):
          command==='model-unknown'?calls.filter(c=>ops.some(o=>o.id===c.operation_id&&['UNKNOWN','RECONCILING','MANUAL_REVIEW'].includes(o.status))):
          command==='model-failures'?calls.filter(c=>c.error_code!==null):
          command==='model-usage'?calls.map(c=>({request_id:c.request_id,usage:c.usage})):calls);
      }
    }else if(agentCommands.includes(command)){
      const scope=args[0]===undefined?undefined:Id.parse(args[0]),store=new SqliteAgentStore(db);
      print(store.atomic(tx=>command==='agent-profiles'?tx.agentList('agent_profiles'):command==='agent-sessions'?tx.agentList('agent_sessions').filter(s=>!scope||s.projectId===scope):command==='agent-dispatches'?tx.agentList('agent_dispatches').filter(d=>!scope||d.binding.attemptId===scope):command==='agent-cancellations'?tx.agentList('agent_cancellations').filter(c=>!scope||c.dispatchId===scope):tx.agentList('agent_event_receipts').filter(r=>!scope||r.observation.dispatchId===scope)));
    }else if(executionCommands.includes(command)){
      const optionalId=args[0]===undefined?undefined:Id.parse(args[0]);
      if(command==='task-attempts')print(attempts.list(optionalId));
      else if(command==='operations')print(operations.list(optionalId));
      else if(command==='unknown-operations')print(operations.list().filter(o=>['UNKNOWN','RECONCILING','MANUAL_REVIEW'].includes(o.status)));
      else if(command==='evidence')print(executionStore.atomic(tx=>tx.list('evidence_records').filter(e=>!optionalId||e.attemptId===optionalId)));
      else if(command==='evidence-verify')print(evidence.verify(Id.parse(arg(0))));
      else if(command==='budgets')print(executionStore.atomic(tx=>tx.list('budget_accounts').filter(a=>!optionalId||a.projectId===optionalId)));
      else if(command==='budget-balance')print(budget.balance(Id.parse(arg(0))));
      else if(command==='budget-ledger')print(budget.ledger().filter(l=>!optionalId||l.projectId===optionalId));
      else if(command==='unsettled-costs')print(budget.unresolved());
      else if(command==='incidents')print(gate.incidents(optionalId));
      else if(command==='incident')print(executionStore.atomic(tx=>tx.get('incident_contexts',Id.parse(arg(0)))));
      else if(command==='execution-recover')print({recoveredOperations:operations.recover()});
      else if(command==='incident-export'){
        const id=Id.parse(arg(0)),format=arg(1);if(!['json','markdown'].includes(format))throw Error('Format must be json or markdown');
        const content=format==='markdown'?gate.markdown(id):JSON.stringify(executionStore.atomic(tx=>tx.get('incident_contexts',id)),null,2);
        if(args[2]){const target=resolve(args[2]);writeFileSync(target,content,{encoding:'utf8',flag:'wx'});print({exported:target,format});}else console.log(content);
      }
    }else if (command === 'worker') {
      const id = args[0] ?? runtime.id(), worker = new EventWorker(engine, id, notificationsFor(db));
      worker.start(); print({ workerId: id, state: 'RUNNING', database: path });
      const stop = (): void => worker.stop();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      await worker.stopped;
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
      print({ workerId: id, state: 'STOPPED' });
    } else if (command === 'init') print({ database: path, node: process.version, sqlite: db.prepare('SELECT sqlite_version() version').get(), journalMode: db.prepare('PRAGMA journal_mode').get(), migrations: db.prepare('SELECT * FROM schema_migrations').all() });
    else if (command === 'events') print(core.events());
    else if (command === 'replay' || command === 'replay-timer') { engine.replay(command === 'replay' ? 'delivery' : 'timer', arg(0), arg(1), arg(2)); print({ requested: true }); }
    else if (command === 'attempts') { const kind = arg(0); if (kind !== 'delivery' && kind !== 'timer') throw new Error('Kind must be delivery or timer'); print(engine.attempts(kind, arg(1))); }
    else if (command === 'worker-stop') { const id = arg(0); if (!engine.status().workers.some(w => w.id === id)) throw new Error('Worker not found'); engine.workerState(id, 'STOP_REQUESTED'); print({ workerId: id, state: 'STOP_REQUESTED' }); }
    else if (command === 'timer-create') print(engine.createTimer(TimerSpecSchema.parse(JSON.parse(readFileSync(resolve(arg(0)), 'utf8')) as unknown)));
    else if (command === 'timer-cancel' || command === 'timer-reschedule') print(engine.changeTimer(arg(0), Number(arg(1)), command === 'timer-cancel' ? null : arg(2)));
    else {
      const status = engine.status(), pending = status.deliveries.filter(d => ['PENDING', 'RETRY', 'LEASED'].includes(d.status));
      const dead = status.deliveries.filter(d => d.status === 'DEAD_LETTER');
      const undistributed = core.events().filter(e => status.consumers.some(c => c.spec.eventTypes.includes(e.eventType) && !status.deliveries.some(d => d.eventId === e.id && d.consumerId === c.id)));
      const summary = { waiting: pending.length, undistributedEvents: undistributed.length, failed: status.deliveries.filter(d => ['RETRY', 'DEAD_LETTER'].includes(d.status)).length, deadLetters: dead.length,
        timerDeadLetters: status.timers.filter(t => t.status === 'DEAD_LETTER').length,
        lastProcessedAt: status.deliveries.map(d => d.processedAt).filter(x => x !== null).sort().at(-1) ?? null,
        recentErrors: status.deliveries.filter(d => d.lastError).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10).map(d => ({ id: d.id, error: d.lastError })) };
      const data = command === 'deliveries' ? status.deliveries : command === 'consumers' ? status.consumers.map(c => ({ ...c, backlog: pending.filter(d => d.consumerId === c.id).length })) :
        command === 'dead' ? { deliveries: dead.map(d => ({ ...d, event: core.events(d.aggregateId).find(e => e.id === d.eventId), attempts: engine.attempts('delivery', d.id) })), timers: status.timers.filter(t => t.status === 'DEAD_LETTER') } : command === 'pending' ? { deliveries: pending, undistributedEvents: undistributed } :
        command === 'due' ? status.timers.filter(t => ['PENDING', 'RETRY'].includes(t.status) && t.availableAt <= runtime.now()) : command === 'timers' ? status.timers : status;
      print({ summary, data });
    }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  finally { db.close(); }
}

