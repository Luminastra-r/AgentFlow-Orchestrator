import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Core, EventEngine, SqliteEventStore, SqliteUnitOfWork, ConsumerRegistry, runtime, openDatabase, migrate } from '../../src/index.js';
import { noOp } from '../fixtures/event-helpers.js';

const path = join(mkdtempSync(join(tmpdir(), 'agentflow-1b-bench-')), 'benchmark.db');
let db = openDatabase(path); migrate(db);
const registry = new ConsumerRegistry(); registry.register(noOp('bench-one')); registry.register(noOp('bench-two'));
let engine = new EventEngine(new SqliteEventStore(db), registry, runtime);
const core = new Core(new SqliteUnitOfWork(db), runtime);
const project = core.createProject({ name: 'Benchmark', repositoryPath: 'D:\\bench' }, 'bench');
engine.register();
const cpu = process.cpuUsage(), memoryBefore = process.memoryUsage(); let peakRssBytes = memoryBefore.rss;
const start = performance.now();
for (let i = 0; i < 1000; i++) engine.receiveExternal({ producer: 'benchmark', messageId: String(i), projectId: project.id, body: { index: i } });
const written = performance.now();
while (engine.discover(256)) { /* cursor batches */ }
const dispatched = performance.now();
assert.equal(engine.status().deliveries.length, 2000);
db.close();
const restart = performance.now(); db = openDatabase(path); migrate(db);
engine = new EventEngine(new SqliteEventStore(db), registry, runtime); engine.recover();
const recovered = performance.now();
let rounds = 0;
while (engine.tick('benchmark-worker') > 0) {
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  assert.ok(++rounds < 10000, 'Bounded backlog drain');
}
const consumed = performance.now(), state = engine.status(), usage = process.cpuUsage(cpu);
assert.equal(state.inboxes.length, 2000); assert.equal(state.deliveries.filter(d => d.status === 'SUCCEEDED').length, 2000);
assert.equal(state.deliveries.filter(d => d.status === 'DEAD_LETTER').length, 0);
const output = {
  measuredAt: runtime.now(), node: process.version, platform: process.platform, architecture: process.arch,
  sqlite: db.prepare('SELECT sqlite_version() version').get()?.version, database: path,
  eventCount: 1000, consumerCount: 2, deliveryCount: state.deliveries.length, completed: state.inboxes.length, failed: 0, deadLetters: 0,
  timingsMs: { sequentialWrites: written - start, dispatch: dispatched - written, restartReconciliation: recovered - restart, consumeRecoveredBacklog: consumed - recovered, total: consumed - start },
  cpuMs: { user: usage.user / 1000, system: usage.system / 1000 },
  memoryBytes: { before: memoryBefore, after: process.memoryUsage(), sampledPeakRss: peakRssBytes }, resourceUsage: process.resourceUsage(),
};
db.close(); mkdirSync('.test-data', { recursive: true }); const report = resolve('.test-data/phase-01b-benchmark-final.json');
writeFileSync(report, JSON.stringify(output, null, 2)); console.log(JSON.stringify({ ...output, report }, null, 2));
