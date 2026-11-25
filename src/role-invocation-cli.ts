import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { z } from 'zod';
import { RoleInvocationInputSchema } from './application/roles/invocation.js';

/** Inspection only: no migration, worker, credential lookup or external transport. */
const [path,project,id]=process.argv.slice(2);
try {
  z.uuid().parse(project);if(id)z.uuid().parse(id);
  if(!path)throw Error('Usage: node dist/src/role-invocation-cli.js <db> <project-id> [invocation-id]');
  const db=new DatabaseSync(resolve(path),{readOnly:true});
  try {
    const rows=db.prepare("SELECT key,result FROM command_receipts WHERE key LIKE 'role-invocation/%'").all();
    const selected=new Map<string,z.infer<typeof RoleInvocationInputSchema>>();
    for(const row of rows){
      if(!/^role-invocation\/[0-9a-f-]{36}(?:\/deferred)?$/.test(String(row.key)))continue;
      const result=JSON.parse(String(row.result)) as {invocation?:unknown};
      const parsed=RoleInvocationInputSchema.safeParse(String(row.key).endsWith('/deferred')?result:result.invocation);
      if(parsed.success&&parsed.data.scope.project_id===project&&(!id||parsed.data.invocation_id===id))selected.set(parsed.data.invocation_id,parsed.data);
    }
    const invocations=[...selected.values()];
    console.log(JSON.stringify({project_id:project,invocations,live_host_verified:false},null,2));
  }finally{db.close();}
}catch{console.error('INVOCATION_INSPECTION_FAILED: valid existing database and project scope required');process.exitCode=1;}
