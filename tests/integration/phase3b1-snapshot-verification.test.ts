import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeSnapshotFiles } from '../../src/application/delivery/snapshot-verification.js';

test('snapshot observation hashes real files and detects tamper and path escape', t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'af-snapshot-'))); t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(root,'src'));const path=join(root,'src','cli.js');writeFileSync(path,'valid');
 const expectedHash=createHash('sha256').update('valid').digest('hex');
 assert.equal(observeSnapshotFiles(root,[{path:'src/cli.js',expectedHash}]).status,'OBSERVED');
 writeFileSync(path,'tampered');
 assert.equal(observeSnapshotFiles(root,[{path:'src/cli.js',expectedHash}]).status,'UNVERIFIED');
 assert.equal(observeSnapshotFiles(root,[{path:'../outside',expectedHash}]).status,'UNVERIFIED');
 assert.equal(observeSnapshotFiles(root,[]).status,'UNVERIFIED');
});
