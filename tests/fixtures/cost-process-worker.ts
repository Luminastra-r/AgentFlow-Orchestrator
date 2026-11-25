import { readFileSync } from 'node:fs';
import { openDatabase,migrate,ExecutionKernel,SqliteExecutionStore,EvidenceService,LocalEvidenceFiles,BudgetService,runtime,UsageSchema } from '../../src/index.js';
import { z } from 'zod';
const [path,mode,file,stamp]=process.argv.slice(2);if(!path||!file||!stamp)throw Error('Arguments missing');
const db=openDatabase(path,10000);migrate(db);const kernel=new ExecutionKernel(new SqliteExecutionStore(db),{...runtime,now:()=>stamp}),evidence=new EvidenceService(kernel,new LocalEvidenceFiles(`${path}.evidence`)),budget=new BudgetService(kernel,evidence);
try{const value:unknown=JSON.parse(readFileSync(file,'utf8'));if(mode==='settle'){const i=z.object({reservationId:z.string(),usage:UsageSchema,evidenceId:z.string(),key:z.string()}).parse(value);budget.settle(i.reservationId,i.usage,i.evidenceId,i.key);}else{const i=z.object({reservationId:z.string(),expectedCost:z.number(),actualCost:z.number(),evidenceId:z.string(),reason:z.string(),key:z.string()}).parse(value);budget.adjust(i.reservationId,i.expectedCost,i.actualCost,i.evidenceId,i.reason,i.key);}console.log('allowed');}catch{console.log('rejected');}finally{db.close();}
