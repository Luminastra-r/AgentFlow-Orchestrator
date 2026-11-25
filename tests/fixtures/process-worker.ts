import { Core, openDatabase, migrate, SqliteUnitOfWork, runtime } from '../../src/index.js';

const [path, mode, taskId] = process.argv.slice(2);
if (!path) throw new Error('Database path required');
const db = openDatabase(path, 1000); migrate(db);
const core = new Core(new SqliteUnitOfWork(db), runtime);
if (mode === 'committed') {
  const result = core.createProject({ name: 'Child process', repositoryPath: 'D:\\child' }, 'child-project');
  process.send?.({ kind: 'committed', id: result.id }); db.close();
} else if (mode === 'crash-transition') {
  if (!taskId) throw new Error('Task required');
  // Fail after the UPDATE has reached SQLite but before transaction commit.
  db.function('crash_now', () => { process.exit(23); });
  db.exec("CREATE TEMP TRIGGER crash_after_update AFTER UPDATE ON tasks WHEN NEW.status='READY' BEGIN SELECT crash_now(); END");
  core.transition(taskId, 1, 'READY', 'crash injection', {}, 'crash-retry');
} else {
  db.exec('BEGIN IMMEDIATE');
  process.send?.({ kind: 'locked' });
  const release = (): void => { db.exec('COMMIT'); db.close(); process.disconnect?.(); };
  if (mode === 'timed-lock') setTimeout(release, 350);
  else process.once('message', release);
}
