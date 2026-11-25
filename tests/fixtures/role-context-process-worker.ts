import { readFileSync } from 'node:fs';
import { openDatabase,AgentRegistry,SqliteAgentStore,runtime,type RoleContractConfig } from '../../src/index.js';
const [mode,path,file]=process.argv.slice(2);if(!path||!file)throw Error('Arguments required');
const input=JSON.parse(readFileSync(file,'utf8')) as {config:RoleContractConfig;key:string};
const db=openDatabase(path);
if(mode==='crash'){
  db.function('phase_role_crash',()=>{process.exit(39);});
  db.exec('CREATE TEMP TRIGGER phase_role_crash_trigger AFTER INSERT ON role_contract_versions BEGIN SELECT phase_role_crash(); END;');
}
const registry=new AgentRegistry(new SqliteAgentStore(db),runtime),result=registry.registerRoleContract(input.config,input.key);
console.log(JSON.stringify({id:result.id,hash:result.content_hash}));db.close();
