import { readFileSync } from 'node:fs';
import { dshMeteringPreflight } from './application/dsh-preflight.js';
const [command,file]=process.argv.slice(2);
if(command!=='preflight'||!file){console.error('Usage: npm run dsh-metering -- preflight <deployment-manifest.json>');process.exitCode=1;}
else {try{const result=dshMeteringPreflight(JSON.parse(readFileSync(file,'utf8')) as unknown);console.log(JSON.stringify(result,null,2));if(result.status!=='PASS')process.exitCode=1;}catch{console.error('PREFLIGHT_INPUT_REJECTED');process.exitCode=1;}}
