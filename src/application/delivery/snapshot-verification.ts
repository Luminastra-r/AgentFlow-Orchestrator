import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { Hash, Text } from '../../domain/models.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import { CoverageSchema, CoverageBindingsSchema, validateCriterionCoverage } from './criterion-coverage.js';

/** Point-in-time file observations only; does not lock the workspace or establish quiescence. */
export function observeSnapshotFiles(rootInput:string, entries:readonly {path:string;expectedHash:string}[]) {
 const gaps:string[]=[],observations:{path:string;hash:string}[]=[];
 try {
  if(!isAbsolute(rootInput))throw Error('Root must be absolute');
  const root=realpathSync(rootInput);
  if(resolve(rootInput)!==root)throw Error('Root contains a link or alias');
  const rootStat=lstatSync(root);if(!rootStat.isDirectory())throw Error('Root is not a directory');
  const names=new Set<string>();
  for(const entry of entries){
   try {
    Hash.parse(entry.expectedHash);Text.parse(entry.path);
    if(isAbsolute(entry.path)||entry.path.split(/[\\/]/).some(p=>p==='..'||p===''||p==='.')||/^[A-Za-z]:/.test(entry.path))throw Error('Invalid relative path');
    const full=resolve(root,entry.path),rel=relative(root,full);
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('Path escapes root');
    const canonical=process.platform==='win32'?rel.toLowerCase():rel;
    if(names.has(canonical))throw Error('Duplicate path');names.add(canonical);
    let cursor=root;for(const part of rel.split(sep)){cursor=resolve(cursor,part);if(lstatSync(cursor).isSymbolicLink())throw Error('Link prohibited');}
    if(realpathSync(full)!==full||!lstatSync(full).isFile())throw Error('Non-regular file or path alias');
    const hash=createHash('sha256').update(readFileSync(full)).digest('hex');observations.push({path:entry.path,hash});
    if(hash!==entry.expectedHash)gaps.push(`Hash mismatch: ${entry.path}`);
   }catch(error){gaps.push(`Cannot verify ${entry.path}: ${error instanceof Error?error.message:'unknown'}`);}
  }
 }catch(error){gaps.push(`Cannot verify snapshot root: ${error instanceof Error?error.message:'unknown'}`);}
 if(!entries.length)gaps.push('Snapshot has no required files');
 return {status:gaps.length?'UNVERIFIED' as const:'OBSERVED' as const,gaps,observations};
}

/** Coverage is revalidated before and after filesystem observations. This is
 * deliberately not a formal acceptance and cannot fence concurrent writers. */
export function observeApprovedSnapshot(kernel:ExecutionKernel,evidence:EvidenceService,planVersionId:string,contract:unknown,coverageInput:unknown,bindingsInput:unknown,root:string){
 const coverage=CoverageSchema.parse(coverageInput),bindings=CoverageBindingsSchema.parse(bindingsInput);
 const before=validateCriterionCoverage(kernel,evidence,planVersionId,contract,coverage,bindings);
 if(!before.valid)return {status:'UNVERIFIED' as const,gaps:before.gaps,observations:[]};
 const entries:{path:string;expectedHash:string}[]=[];
 const required=new Map<string,string>();
 for(const criterion of coverage.criteria)for(const item of criterion.artifacts){const old=required.get(item.snapshotPath);if(old&&old!==item.taskKey)return {status:'UNVERIFIED' as const,gaps:['Multiple tasks claim the same snapshot path'],observations:[]};required.set(item.snapshotPath,item.taskKey);}
 const sourceSchema=z.object({runtimeSource:z.object({name:Text,observedHash:Hash,source:z.literal('AUTHORIZED_FILE_READ')})});
 try{
  kernel.store.atomic(tx=>{
   for(const [path,taskKey] of required){
    const links=bindings.artifacts.filter(b=>b.taskKey===taskKey&&b.snapshotPath===path);if(links.length!==1)throw Error('Missing artifact binding');
    const record=tx.get('evidence_records',links[0]!.evidenceId),inspection=evidence.inspect(record),source=sourceSchema.parse(inspection.content);
    if(!inspection.valid||record.evidenceSource!=='RUNTIME_OBSERVATION'||record.issuer!=='authorized-file-collector'||source.runtimeSource.name!==path)throw Error('Invalid collector evidence');
    entries.push({path,expectedHash:source.runtimeSource.observedHash});
   }
  });
 }catch(error){return {status:'UNVERIFIED' as const,gaps:[error instanceof Error?error.message:'Evidence invalid'],observations:[]};}
 const result=observeSnapshotFiles(root,entries);
 const after=validateCriterionCoverage(kernel,evidence,planVersionId,contract,coverage,bindings);
 if(!after.valid||after.coverageHash!==before.coverageHash)return {status:'UNVERIFIED' as const,gaps:[...result.gaps,...after.gaps,'Coverage changed during observation'],observations:result.observations};
 return result;
}
