import type { TestContext } from 'node:test';
import { executionFixture, planSnapshot } from './execution-helpers.js';

/** A shared approved plan with five Tasks using the existing local FakeAgent and Gate.
 * FakeAgent stores JSON evidence blobs; it does not produce an executable CLI. */
export function miniExecutionFixture(t: TestContext) {
  const f = executionFixture(t);
  const base = planSnapshot(f.task.spec.executionContract!);
  const spec = base.tasks[0]!;
  const tasks = ['A','B','C','D','E'].map(key => ({...spec, key, title:`Mini ${key}`}));
  const snapshot = {...base, tasks, milestones:[
    {key:'MODEL',title:'Model',criteria:['Storage'],taskKeys:['A','B']},
    {key:'FEATURE',title:'Feature',criteria:['Commands'],taskKeys:['C','D']},
    {key:'DELIVERY',title:'Delivery',criteria:['Integration'],taskKeys:['E']},
  ]};
  const version = f.core.createVersion(f.plan.id,f.version.id,snapshot,'mini-worker-version');
  f.core.approveVersion(version.id,version.rowVersion,version.contentHash,'test controller','mini-worker-approve');
  f.core.activateVersion(version.id,f.version.id,'mini-worker-activate');
  f.core.refreshReadiness(version.id,'mini-worker-ready');
  return {...f,version};
}
