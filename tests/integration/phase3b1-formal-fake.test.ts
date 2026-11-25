import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from '../fixtures/helpers.js';
import { ExecutionKernel, SqliteExecutionStore, runtime } from '../../src/index.js';
import { FORMAL_POLICY_MARKER, validateFakeFormalPolicy } from '../../src/application/delivery/formal-fake.js';

test('formal policy must be exactly bound to approved delivery, coverage and milestone criteria', t => {
 const f=fixture(t), project=f.core.createProject({name:'p',repositoryPath:f.directory},'p'), plan=f.core.createPlan(project.id,'p','plan');
 const contract={projectId:project.id,version:1,originalGoalReference:'r',goalStatement:'g',inScope:['x'],outOfScope:[],requiredDeliverables:['cli'],milestoneRequirements:['M'],integrationRequirements:['runs'],finalAcceptanceCriteria:['works'],requiredToolCapabilities:[],workflowPolicyReference:'w',workspacePolicyReference:'w',budgetPolicyReference:'b',securityPolicyReference:'s',humanFinalApprovalRequired:true,supersedesReference:null};
 const coverage={projectId:project.id,criteria:['runs','works'].map(criterion=>({criterion,taskKeys:['A'],artifacts:[{taskKey:'A',snapshotPath:'cli.js'}],checks:[{taskKey:'A',checkId:'test'}]}))};
 const policy={projectId:project.id,integrationChecks:[{id:'integration',criterion:'runs'},{id:'functionality',criterion:'works'}],deliverables:[{name:'cli',paths:['cli.js']}],milestones:[{key:'M',taskKeys:['A'],criteria:[{criterion:'complete',coverageCriteria:['works']}]}]};
 const snapshot={requirements:['R','delivery-contract-sha256:'+runtime.hash(contract),'delivery-coverage-sha256:'+runtime.hash(coverage),FORMAL_POLICY_MARKER+runtime.hash(policy)],tasks:[{key:'A',title:'a',requirementIds:['R'],expectedOutputs:['cli'],requiredChecks:[],reviewerRequired:false}],dependencies:[],milestones:[{key:'M',title:'m',criteria:['complete'],taskKeys:['A']}]};
 const v=f.core.createVersion(plan.id,null,snapshot,'v');f.core.approveVersion(v.id,v.rowVersion,v.contentHash,'owner','approve');f.core.activateVersion(v.id,null,'active');
 const kernel=new ExecutionKernel(new SqliteExecutionStore(f.db),runtime);
 assert.equal(validateFakeFormalPolicy(kernel,v.id,contract,coverage,policy).valid,true);
 assert.equal(validateFakeFormalPolicy(kernel,v.id,contract,coverage,{...policy,deliverables:[{name:'cli',paths:['other']}]}).valid,false);
 assert.throws(()=>validateFakeFormalPolicy(kernel,v.id,contract,coverage,{...policy,milestones:[]}));
});
