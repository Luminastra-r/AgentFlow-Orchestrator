import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, snapshot } from '../fixtures/helpers.js';
import { runtime, ExecutionKernel, SqliteExecutionStore, EvidenceService, LocalEvidenceFiles } from '../../src/index.js';
import { COVERAGE_MARKER, validateCriterionCoverage } from '../../src/application/delivery/criterion-coverage.js';

test('coverage requires approved hash binding, exact criteria, and current trusted accepted evidence', t => {
  const f=fixture(t), project=f.core.createProject({name:'coverage',repositoryPath:f.directory},'coverage-project'), plan=f.core.createPlan(project.id,'plan','coverage-plan');
  const contract={projectId:project.id,version:1,originalGoalReference:'request',goalStatement:'goal',inScope:['feature'],outOfScope:[],requiredDeliverables:['cli'],milestoneRequirements:['one'],integrationRequirements:['run'],finalAcceptanceCriteria:['works'],requiredToolCapabilities:[],workflowPolicyReference:'w',workspacePolicyReference:'ws',budgetPolicyReference:'b',securityPolicyReference:'s',humanFinalApprovalRequired:true,supersedesReference:null};
  const coverage={projectId:project.id,criteria:[{criterion:'run',taskKeys:['A'],artifacts:[{taskKey:'A',snapshotPath:'cli.js'}],checks:[{taskKey:'A',checkId:'run'}]}]};
  const bindings={artifacts:[{taskKey:'A',snapshotPath:'cli.js',evidenceId:randomUUID()}],checks:[{taskKey:'A',checkId:'run',evidenceId:randomUUID()}]};
  const base=snapshot(['A']);
  const v=f.core.createVersion(plan.id,null,{...base,requirements:[...base.requirements,'delivery-contract-sha256:'+runtime.hash(contract),COVERAGE_MARKER+runtime.hash(coverage)]},'coverage-v');
  f.core.approveVersion(v.id,v.rowVersion,v.contentHash,'owner','coverage-approve'); f.core.activateVersion(v.id,null,'coverage-active');
  const kernel=new ExecutionKernel(new SqliteExecutionStore(f.db),runtime), evidence=new EvidenceService(kernel,new LocalEvidenceFiles(`${f.path}.evidence`));
  const result=validateCriterionCoverage(kernel,evidence,v.id,contract,coverage,bindings);
  assert.equal(result.valid,false);
  assert.ok(result.gaps.some(g=>g.includes('Criterion coverage')));
  assert.ok(result.gaps.some(g=>g.includes('outside current accepted scope')));
  const changed=validateCriterionCoverage(kernel,evidence,v.id,contract,{...coverage,projectId:randomUUID()},bindings);
  assert.ok(changed.gaps.includes('Project mismatch'));
  assert.ok(changed.gaps.includes('Coverage not bound by approved plan'));
});

