import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { activeFixture } from '../fixtures/helpers.js';
import { ExecutionKernel, SqliteExecutionStore, openDatabase, runtime } from '../../src/index.js';
import { evaluateIntegration, recordIncompleteIntegration } from '../../src/application/delivery/integration.js';
import type { EvidenceService } from '../../src/application/execution/evidence.js';

test('incomplete result survives producer exit and retry against SQLite', t => {
  const f = activeFixture(t, ['A']);
  const indexUrl = pathToFileURL(resolve('dist/src/index.js')).href;
  const integrationUrl = pathToFileURL(resolve('dist/src/application/delivery/integration.js')).href;
  const script = `const m=await import(${JSON.stringify(indexUrl)});const i=await import(${JSON.stringify(integrationUrl)});const db=m.openDatabase(process.argv[1]);const k=new m.ExecutionKernel(new m.SqliteExecutionStore(db),m.runtime);i.recordIncompleteIntegration(k,process.argv[2],'child-incomplete');process.exit(0)`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.path, f.version.id], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  const reopened = openDatabase(f.path); t.after(() => reopened.close());
  const kernel = new ExecutionKernel(new SqliteExecutionStore(reopened), runtime);
  const result = recordIncompleteIntegration(kernel, f.version.id, 'child-incomplete');
  assert.equal(result.status, 'INCOMPLETE');
  assert.equal(f.core.events(f.project.id).filter(e => e.id === result.eventId).length, 1);
});

test('committed execution claim remains non-fresh after restart', t => {
  const f = activeFixture(t, ['A']);
  const schema = z.object({ claimed: z.literal(true) });
  const key = 'check-after-interruption/claim', input = { config: 'host-config', baselineHash: 'baseline' };
  const first = new ExecutionKernel(new SqliteExecutionStore(f.db), runtime).once('delivery-integration-claim', key, input, schema, () => ({ claimed: true as const }));
  assert.equal(first.fresh, true);
  const reopened = openDatabase(f.path); t.after(() => reopened.close());
  const second = new ExecutionKernel(new SqliteExecutionStore(reopened), runtime).once('delivery-integration-claim', key, input, schema, () => { throw new Error('must not run'); });
  assert.equal(second.fresh, false);
  assert.throws(() => new ExecutionKernel(new SqliteExecutionStore(reopened), runtime).once('delivery-integration-claim', key, { ...input, baselineHash: 'other' }, schema, () => ({ claimed: true as const })));
});

test('integration execution is unauthorized by default before touching workspace', () => {
  const config = { projectId: randomUUID(), planVersionId: randomUUID(), root: 'missing', taskIds: [randomUUID()], files: [{path:'x', sha256:'a'.repeat(64)}], executable: 'missing', args: [], timeoutMs: 1000 };
  assert.throws(() => evaluateIntegration({} as ExecutionKernel, {} as EvidenceService, config, 'unauthorized'), /authorization/i);
});
