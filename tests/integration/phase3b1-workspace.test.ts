import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assessParallel, preflightWorkspace, type WorkspaceIsolationContract } from '../../src/application/workspace/isolation.js';
const contract = (root: string): WorkspaceIsolationContract => ({projectId:'p',taskId:'a',attemptId:'x',workspaceId:'w',repositoryIdentity:'repo',repositoryRoot:root,baseCommit:'abc',branchReference:'main',worktreePath:join(root,'a'),expectedModifiedPaths:['src/a.ts'],protectedPaths:[],executionOwner:'a',buildOutputScope:join(root,'out-a'),dependencyCacheScope:join(root,'cache-a'),integrationTargetReference:'main',sharedResources:[],pendingDependencies:[]});
test('parallel declarations conservatively classify conflicts and unknown scope', () => {
 const a=contract('C:/work'); const b={...a,taskId:'b',branchReference:'other',worktreePath:'C:/work/b',expectedModifiedPaths:['src/b.ts'],buildOutputScope:'C:/work/out-b',dependencyCacheScope:'C:/work/cache-b'};
 assert.equal(assessParallel(a,b).decision,'PARALLEL_ELIGIBLE');
 assert.equal(assessParallel(a,{...b,expectedModifiedPaths:['src/a.ts']}).decision,'SERIAL_REQUIRED');
 assert.equal(assessParallel(a,{...b,expectedModifiedPaths:['src/schema.ts']}).decision,'SERIAL_REQUIRED');
 assert.equal(assessParallel(a,{...b,baseCommit:'different'}).decision,'INTEGRATION_REQUIRED');
 assert.equal(assessParallel(a,{...b,buildOutputScope:a.buildOutputScope}).decision,'SERIAL_REQUIRED');
 assert.equal(assessParallel(a,{...b,expectedModifiedPaths:null}).decision,'UNKNOWN');
 assert.equal(assessParallel(a,{...b,expectedModifiedPaths:[]}).decision,'UNKNOWN');
 const {sharedResources: _resources, ...withoutResources}=b;
 const {pendingDependencies: _dependencies, ...withoutDependencies}=b;
 assert.equal(assessParallel(a,withoutResources).decision,'UNKNOWN');
 assert.equal(assessParallel(a,withoutDependencies).decision,'UNKNOWN');
});
test('preflight handles absent git repository and path escape without writes', () => {
 const dir=mkdtempSync(join(tmpdir(),'af-preflight-')); try { const c=contract(dir); assert.equal(preflightWorkspace(c,dir).status,'NOT_AVAILABLE'); assert.equal(preflightWorkspace({...c,worktreePath:join(dir,'..','escape')},dir).status,'BLOCKED'); } finally {rmSync(dir,{recursive:true,force:true});}
});
test('preflight reads clean and dirty temporary repository', () => {
 const dir=mkdtempSync(join(tmpdir(),'af-git-')); try { const git=(...args:string[])=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',stdio:'pipe'}).trim(); git('init','-b','main'); git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','base'); const c={...contract(dir),baseCommit:git('rev-parse','HEAD'),repositoryIdentity:realpathSync(join(dir,'.git')),worktreePath:dir}; assert.equal(preflightWorkspace(c,dir).status,'READY'); assert.equal(preflightWorkspace({...c,worktreePath:join(dir,'planned')},dir).status,'BLOCKED'); writeFileSync(join(dir,'dirty.txt'),'dirty'); assert.equal(preflightWorkspace(c,dir).status,'BLOCKED'); } finally {rmSync(dir,{recursive:true,force:true});}
});




