import { lstatSync,readFileSync,realpathSync,existsSync } from 'node:fs';
import { isAbsolute,relative,resolve,sep } from 'node:path';
import { ensure } from '../../domain/errors.js';
import { digest } from '../security/inventory.js';

/** Read authority is supplied by the host, never by an include or package manifest. */
export class AuthorizedRuntimeFiles {
  readonly roots:readonly string[];
  readonly observed=new Map<string,string>();
  private bytes=0;
  constructor(roots:readonly string[],readonly options:{allowAuthorizedLinks?:boolean}={}){this.roots=roots.map(p=>realpathSync(p));}
  authorize(path:string){
    const absolute=resolve(path),root=this.roots.find(r=>{const rel=relative(r,absolute);return !rel.startsWith('..')&&!isAbsolute(rel);});
    ensure(root,'UNAUTHORIZED_RUNTIME_PATH','Path outside authorized runtime roots');
    let current=root;
    for(const part of relative(root,absolute).split(sep).filter(Boolean)){current=resolve(current,part);if(existsSync(current)&&lstatSync(current).isSymbolicLink()){ensure(this.options.allowAuthorizedLinks,'UNAUTHORIZED_RUNTIME_PATH','Links require explicit capability');const target=realpathSync(current);ensure(this.roots.some(r=>{const rel=relative(r,target);return !rel.startsWith('..')&&!isAbsolute(rel);}),'UNAUTHORIZED_RUNTIME_PATH','Link target outside authorized roots');}}
    if(existsSync(absolute)){const actual=realpathSync(absolute);ensure(this.options.allowAuthorizedLinks||actual===absolute,'UNAUTHORIZED_RUNTIME_PATH','Noncanonical or redirected path');ensure(this.roots.some(r=>{const rel=relative(r,actual);return !rel.startsWith('..')&&!isAbsolute(rel);}),'UNAUTHORIZED_RUNTIME_PATH','Real path outside authorized roots');return actual;}
    return absolute;
  }
  read(path:string){const p=this.authorize(path),stat=lstatSync(p);ensure(stat.isFile()&&stat.size<=1048576,'RUNTIME_FILE_LIMIT','Bounded regular runtime file required');
    ensure(this.observed.size<1024&&this.bytes+stat.size<=16777216,'RUNTIME_FILE_LIMIT','Runtime read limit');const b=readFileSync(p);this.bytes+=b.length;this.observed.set(p,digest(b));return b.toString('utf8');}
  exists(path:string){return existsSync(this.authorize(path));}
}
