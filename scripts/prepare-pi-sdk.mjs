// Apply the exact upstream DSH patch to the test SDK, idempotently.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const root=resolve('node_modules/@earendil-works/pi-ai'),patch=resolve('tests/fixtures/vendor/pi-ai-1.3.0.patch');
if(JSON.parse(readFileSync(resolve(root,'package.json'),'utf8')).version!=='1.3.0')throw Error('Unexpected pi-ai version');
if(createHash('sha256').update(readFileSync(patch)).digest('hex')!=='4e1c90fd00aea42989664504668633033c1962e53c07860901edb4f72d843765')throw Error('DSH patch checksum mismatch');
const run=args=>spawnSync('git',['-C',root,'apply',...args,patch],{windowsHide:true,encoding:'utf8'});
if(run(['--reverse','--check']).status!==0){const checked=run(['--check']);if(checked.status!==0)throw Error('SDK patch preimage mismatch');if(run([]).status!==0)throw Error('SDK patch failed');}
