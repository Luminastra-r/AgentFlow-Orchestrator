import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../persistence/sqlite/database.js';

/** Evaluate existing business services against an isolated in-memory copy. The source is read-only. */
export function dryRunDatabase(source:DatabaseSync):DatabaseSync {
  const target=new DatabaseSync(':memory:');target.exec('PRAGMA foreign_keys=OFF');migrate(target);
  const tables=source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations' ORDER BY name").all();
  const quote=(name:string)=>`"${name.replaceAll('"','""')}"`;
  try{for(const table of tables){const name=String(table.name),columns=source.prepare(`PRAGMA table_xinfo(${quote(name)})`).all().filter(c=>c.hidden===0).map(c=>String(c.name));const rows=source.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`).all();const insert=target.prepare(`INSERT INTO ${quote(name)}(${columns.map(quote).join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);for(const row of rows)insert.run(...columns.map(c=>row[c]!));}target.exec('PRAGMA foreign_keys=ON');return target;}catch(e){target.close();throw e;}
}
