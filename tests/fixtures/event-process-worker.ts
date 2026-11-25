import { Core, openDatabase, migrate, SqliteUnitOfWork, runtime, ConsumerRegistry, EventEngine, SqliteEventStore, type EventConsumer } from '../../src/index.js';
import { noOp } from './event-helpers.js';
const [path, mode, projectId] = process.argv.slice(2);
if (!path || !mode || !projectId) throw new Error('Arguments required');
const db = openDatabase(path), store = new SqliteEventStore(db), registry = new ConsumerRegistry(); migrate(db);
const core = new Core(new SqliteUnitOfWork(db), runtime);
const consumer: EventConsumer = { ...noOp('process-effect'), handle(e, ctx) {
  ctx.core.createProject({ name: 'Process effect', repositoryPath: 'D:\\process-effect' }, ctx.key('effect'));
  if (mode === 'consumer-tx') process.exit(31);
  return { outcome: 'APPLIED', detail: e.id };
} };
registry.register(consumer); const engine = new EventEngine(store, registry, runtime);
if (mode === 'source-commit') { engine.receiveExternal({ producer: 'test', messageId: 'source-process', projectId, body: { value: 1 } }); process.exit(29); }
if (mode === 'recovery-crash') {
  db.function('crash_now', () => { process.exit(35); });
  db.exec("CREATE TEMP TRIGGER recovery_crash AFTER INSERT ON event_deliveries BEGIN SELECT crash_now(); END");
  engine.recover();
} else if (mode === 'recover') {
  engine.recover(); while (engine.tick('recovery-process')) { /* drain */ }
  process.send?.({ result: 'recovered' });
} else if (mode === 'timer-crash') {
  db.function('crash_now', () => { process.exit(34); });
  db.exec("CREATE TEMP TRIGGER timer_crash BEFORE UPDATE ON timers WHEN NEW.status='SUCCEEDED' BEGIN SELECT crash_now(); END");
  const timer = engine.claim('timer', 'timer-process', 1000); if (!timer) throw new Error('No timer'); engine.fireTimer(timer.id, 'timer-process', timer.leaseToken);
} else {
  engine.recover(); const job = engine.claim('delivery', 'process-worker', 1000); if (!job) throw new Error('No delivery');
  if (mode === 'claim-exit') process.exit(30);
  if (mode === 'claim-wait') {
    process.send?.({ claimed: job.id });
    process.once('message', () => { engine.executeDelivery(job.id, 'process-worker', job.leaseToken); db.close(); process.disconnect?.(); });
  } else {
    if (mode === 'consumer-before-ack') {
      db.function('crash_now', () => { process.exit(32); });
      db.exec("CREATE TEMP TRIGGER ack_crash BEFORE UPDATE ON event_deliveries WHEN NEW.status='SUCCEEDED' BEGIN SELECT crash_now(); END");
    }
    engine.executeDelivery(job.id, 'process-worker', job.leaseToken);
    if (mode === 'consumer-after-commit') process.exit(33);
  }
}
if (mode !== 'claim-wait') { db.close(); process.disconnect?.(); }
void core;
