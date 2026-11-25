import type { DatabaseSync } from 'node:sqlite';
import type { ModelCallRecord, ModelJournal } from '../../../ports/model-journal.js';
import type { ModelUsage } from '../../../domain/model-gateway.js';
export class SqliteModelJournal implements ModelJournal {
  databaseBinding(){return this.db;}
  constructor(private readonly db:DatabaseSync){}
  insert(r:ModelCallRecord){this.db.prepare('INSERT INTO model_calls VALUES (?,?,?)').run(r.request_id,r.operation_id,JSON.stringify(r));}
  finish(id:string,providerRequestId:string|null,usage:ModelUsage|null,error:string|null){
    this.db.prepare("UPDATE model_calls SET data=json_set(data,'$.provider_request_id',json(?),'$.usage',json(?),'$.error_code',json(?)) WHERE request_id=?")
      .run(JSON.stringify(providerRequestId),JSON.stringify(usage),JSON.stringify(error),id);
  }
  list(){return this.db.prepare('SELECT data FROM model_calls ORDER BY rowid').all().map(r=>JSON.parse(String(r.data)) as ModelCallRecord);}
}
