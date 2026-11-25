import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { coverageCrossRoleFixture } from '../fixtures/phase3b1-coverage-acp-fixture.js';
import { validateCriterionCoverage } from '../../src/application/delivery/criterion-coverage.js';
import { observeApprovedSnapshot } from '../../src/application/delivery/snapshot-verification.js';

test('Fake ACP creates and collects real artifact before original Gate accepts reviewed result', async t => {
  const f = await coverageCrossRoleFixture(t);
  async function publish(invocationId:string,parent:string|null) {
    f.collect();
    const view = f.invocations.get(invocationId,f.project.id);
    assert.equal(view.operation?.status,'SUCCEEDED');
    const records = f.kernel.store.atomic(tx => tx.list('evidence_records').filter(e => e.attemptId === f.a.id));
    const artifacts = records.filter(e => e.evidenceType === 'FILE_ARTIFACT' && e.operationId === view.operation!.id);
    assert.equal(artifacts.length,1);
    const manifest = records.filter(e => e.evidenceType === 'FILE_MANIFEST').at(-1)!;
    const snapshot = f.kernel.runtime.hash(artifacts.map(e => ({id:e.id,hash:e.contentHash})).sort((a,b)=>a.id.localeCompare(b.id)));
    const check = spawnSync(process.execPath,['-e',"const fs=require('fs');const a=JSON.parse(fs.readFileSync(process.argv[1]));if(!a.inputId||!a.inputHash||!a.output)process.exit(1)",join(f.root,'output.json')],{encoding:'utf8',windowsHide:true});
    assert.equal(check.status,0);
    const report = f.evidence.recorder('SYSTEM_VERIFICATION','fake-test-runner').record({attemptId:f.a.id,operationId:view.operation!.id,evidenceType:'TEST_REPORT',content:{checkId:'artifact-test',passed:true,snapshotDigest:snapshot,exitCode:check.status}},f.clock.id());
    f.evidence.verify(report.id);
    return f.results.create({invocation_id:invocationId,project_id:f.project.id,artifact_evidence_ids:artifacts.map(e=>e.id),manifest_evidence_id:manifest.id,test_evidence_ids:[report.id],parent_result_set_id:parent},f.clock.id());
  }
  assert.notEqual(f.gate.submit(f.a.id,'initial missing evidence','mini-initial').status,'ACCEPTED');
  const pkg = f.assemble('pm'), pmId = f.clock.id();
  await f.invocations.invoke({invocation_id:pmId,dispatch_protocol:'ATOMIC_V1',scope:f.scope,role_contract_id:f.roles.pm!.id,context_package_id:pkg.id,budget_account_id:f.account.id,estimated_cost:500000,source_authorization_reference:f.version.id,deadline:new Date(Date.parse(f.clock.now())+120000).toISOString(),max_output_tokens:100,timeout_ms:2000},'mini-pm');
  const planner = await f.edge('pm','planner',[],pmId);
  const builder = await f.edge('planner','builder',[],planner.id,f.builderHandoff);
  const first = await publish(builder.id,null);
  const review1 = await f.edge('builder','reviewer',[first.id],builder.id);
  const response1 = (review1.view.receipt as {model_response_evidence_id:string}).model_response_evidence_id;
  const report1 = f.results.review({invocation_id:review1.id,project_id:f.project.id,result_set_id:first.id,provider_response_evidence_id:response1},'mini-review-1');
  assert.notEqual(f.gate.submit(f.a.id,'review requested changes','mini-first-gate').status,'ACCEPTED');
  const pm = await f.edge('reviewer','pm',[report1.id],review1.id);
  const repaired = await f.edge('pm','builder',[],pm.id);
  const second = await publish(repaired.id,first.id);
  const review2 = await f.edge('builder','reviewer',[second.id],repaired.id);
  const response2 = (review2.view.receipt as {model_response_evidence_id:string}).model_response_evidence_id;
  const report2 = f.results.review({invocation_id:review2.id,project_id:f.project.id,result_set_id:second.id,provider_response_evidence_id:response2},'mini-review-2');
  await f.edge('reviewer','pm',[report2.id],review2.id);
  assert.equal(f.gate.submit(f.a.id,'verified fake result','mini-final-gate').status,'ACCEPTED');
  const task = f.core.getTask(f.task.id);
  assert.equal(task.status,'COMPLETED');
  const acceptance = f.kernel.store.atomic(tx => tx.repositories.acceptances.get(task.acceptanceId!));
  const bindings = {
    artifacts:[{taskKey:'files',snapshotPath:'output.json',evidenceId:acceptance.artifactEvidenceIds[0]!}],
    checks:[{taskKey:'files',checkId:'artifact-test',evidenceId:acceptance.checks[0]!.evidenceId}],
  };
  const result = validateCriterionCoverage(f.kernel,f.evidence,f.version.id,f.contract,f.coverage,bindings);
  assert.equal(result.valid,true,JSON.stringify(result.gaps));
  const observed = observeApprovedSnapshot(f.kernel,f.evidence,f.version.id,f.contract,f.coverage,bindings,f.root);
  assert.equal(observed.status,'OBSERVED',JSON.stringify(observed.gaps));
  writeFileSync(join(f.root,'output.json'),'tampered');
  const stale = observeApprovedSnapshot(f.kernel,f.evidence,f.version.id,f.contract,f.coverage,bindings,f.root);
  assert.equal(stale.status,'UNVERIFIED');
  assert.ok(stale.gaps.some(g => g.includes('Hash mismatch')));
  assert.equal(f.core.getTask(f.task.id).status,'COMPLETED');
});
