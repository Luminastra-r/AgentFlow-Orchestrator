import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { assessContract, CONTRACT_MARKER } from '../../src/application/delivery/contract.js';
import { ExecutionKernel } from '../../src/application/execution/kernel.js';
import { recordIncompleteIntegration } from '../../src/application/delivery/integration.js';
import type { ExecutionStore } from '../../src/ports/execution-store.js';
import { randomUUID } from 'node:crypto';

test('delivery contract requires its exact hash in the active approved plan', () => {
  const projectId = '7fce7f36-d488-4bc6-8ac1-a11d95a41bce', planVersionId = '50d96891-e9d0-4689-9210-26b69f27a951';
  const contract = { projectId, version: 1, originalGoalReference: 'user request', goalStatement: 'deliver CLI', inScope: ['CLI'], outOfScope: [], requiredDeliverables: ['CLI'], milestoneRequirements: ['core'], integrationRequirements: ['integration test'], finalAcceptanceCriteria: ['runs'], requiredToolCapabilities: [], workflowPolicyReference: 'workflow', workspacePolicyReference: 'workspace', budgetPolicyReference: 'budget', securityPolicyReference: 'security', humanFinalApprovalRequired: true, supersedesReference: null };
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  let snapshot = { requirements: [CONTRACT_MARKER + hash(contract)] };
  const version = { id: planVersionId, planId: 'plan', status: 'APPROVED', get snapshot() { return snapshot; }, get contentHash() { return hash(snapshot); }, get approval() { return { contentHash: hash(snapshot), actor: 'human' }; } };
  const plan = { projectId, activeVersionId: planVersionId };
  const kernel = { runtime: { hash }, store: { atomic: (fn: (tx: unknown) => unknown) => fn({ repositories: { versions: { get: () => version }, plans: { get: () => plan } } }) } } as unknown as ExecutionKernel;
  assert.equal(assessContract(kernel, contract, planVersionId).effective, true);
  assert.equal(assessContract(kernel, { ...contract, goalStatement: 'expanded goal' }, planVersionId).effective, false);
  snapshot = { requirements: [CONTRACT_MARKER + hash(contract), CONTRACT_MARKER + hash(contract)] };
  assert.equal(assessContract(kernel, contract, planVersionId).effective, false);
  snapshot = { requirements: [CONTRACT_MARKER + hash(contract)] };
  plan.activeVersionId = 'other';
  assert.equal(assessContract(kernel, contract, planVersionId).effective, false);
});

test('incomplete integration is persisted as one event and idempotent receipt', () => {
  const projectId = randomUUID(), planVersionId = randomUUID(), runId = randomUUID();
  const snapshot = { requirements: ['goal'] };
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const version = { id: planVersionId, planId: randomUUID(), status: 'APPROVED', snapshot, contentHash: hash(snapshot), approval: { contentHash: hash(snapshot) } };
  const plan = { projectId, activeVersionId: planVersionId, runId };
  const events: unknown[] = [], receipts = new Map<string, unknown>();
  const tx = { repositories: { versions: { get: () => version }, plans: { get: () => plan },
    events: { append: (e: unknown) => events.push(e), nextSequence: () => events.length + 1 },
    receipts: { get: (key: string) => receipts.get(key), insert: (r: { key: string }) => receipts.set(r.key, r) } } };
  const store = { atomic: (fn: (t: unknown) => unknown) => fn(tx) } as unknown as ExecutionStore;
  const kernel = new ExecutionKernel(store, { hash, id: randomUUID, now: () => '2026-11-07T00:00:00.000Z' });
  const first = recordIncompleteIntegration(kernel, planVersionId, 'integration-1');
  assert.equal(first.status, 'INCOMPLETE');
  assert.deepEqual(recordIncompleteIntegration(kernel, planVersionId, 'integration-1'), first);
  assert.equal(events.length, 1);
  plan.activeVersionId = randomUUID();
  assert.throws(() => recordIncompleteIntegration(kernel, planVersionId, 'integration-2'));
  assert.equal(events.length, 1);
});


test('actual immutable approved plan binds a delivery contract and isolates superseded versions', async t => {
  const { fixture, snapshot } = await import('../fixtures/helpers.js');
  const { SqliteExecutionStore, ExecutionKernel, runtime } = await import('../../src/index.js');
  const f = fixture(t);
  const project = f.core.createProject({name:'Delivery', repositoryPath:f.directory}, 'p3b');
  const plan = f.core.createPlan(project.id, 'Delivery', 'plan3b');
  const contract = {projectId:project.id, version:1, originalGoalReference:'request', goalStatement:'CLI', inScope:['CLI'], outOfScope:[], requiredDeliverables:['CLI'], milestoneRequirements:['core'], integrationRequirements:['test'], finalAcceptanceCriteria:['runs'], requiredToolCapabilities:[], workflowPolicyReference:'workflow', workspacePolicyReference:'workspace', budgetPolicyReference:'budget', securityPolicyReference:'security', humanFinalApprovalRequired:true, supersedesReference:null};
  const s = snapshot(['A']);
  const version = f.core.createVersion(plan.id, null, {...s, requirements:[...s.requirements, CONTRACT_MARKER + runtime.hash(contract)]}, 'v3b');
  const kernel = new ExecutionKernel(new SqliteExecutionStore(f.db), runtime);
  assert.equal(assessContract(kernel, contract, version.id).effective, false);
  f.core.approveVersion(version.id, version.rowVersion, version.contentHash, 'test owner', 'approve3b');
  f.core.activateVersion(version.id, null, 'activate3b');
  assert.equal(assessContract(kernel, contract, version.id).effective, true);
  const { recordIncompleteIntegration } = await import('../../src/application/delivery/integration.js');
  const finding = recordIncompleteIntegration(kernel, version.id, 'integration-3b');
  assert.equal(finding.status, 'INCOMPLETE');
  assert.deepEqual(recordIncompleteIntegration(kernel, version.id, 'integration-3b'), finding);
  assert.equal(f.core.events(project.id).filter(e => e.id === finding.eventId).length, 1);
  const { openDatabase } = await import('../../src/index.js');
  const reopened = openDatabase(f.path);
  t.after(() => reopened.close());
  const againKernel = new ExecutionKernel(new SqliteExecutionStore(reopened), runtime);
  assert.deepEqual(recordIncompleteIntegration(againKernel, version.id, 'integration-3b'), finding);
  const next = f.core.createVersion(plan.id, version.id, snapshot(['A']), 'vnext3b');
  f.core.approveVersion(next.id, next.rowVersion, next.contentHash, 'test owner', 'approve-next3b');
  f.core.activateVersion(next.id, version.id, 'activate-next3b');
  assert.equal(assessContract(kernel, contract, version.id).effective, false);
});


