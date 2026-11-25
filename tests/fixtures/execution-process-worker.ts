import { join } from 'node:path';
import { openDatabase, migrate, ExecutionKernel, SqliteExecutionStore, EvidenceService, LocalEvidenceFiles, BudgetService, OperationService, FakeOperationAdapter, runtime, notificationsFor } from '../../src/index.js';
const [mode, path, id, stamp, key] = process.argv.slice(2);
if (!path || !id || !stamp || !key)
    throw Error('Missing worker arguments');
const db = openDatabase(path, 5000);
migrate(db);
const kernel = new ExecutionKernel(new SqliteExecutionStore(db), { ...runtime, now: () => stamp });
const evidence = new EvidenceService(kernel, new LocalEvidenceFiles(`${path}.evidence`)), budget = new BudgetService(kernel, evidence);
const provider = new FakeOperationAdapter(join(path, '..', 'provider.db'), { idempotentSubmit: false });
try {
    if (mode === 'reserve')
        console.log(JSON.stringify(budget.reserve(id, { inputTokens: 120, outputTokens: 30, cachedTokens: 0 }, key)));
    else {
        const operations = new OperationService(kernel, evidence, budget, [provider]);
        if (mode === 'crash-after-result')
            notificationsFor(db).subscribe(() => { if (operations.get(id).status === 'SUCCEEDED')
                process.exit(43); });
        if (mode === 'crash-after')
            provider.onAccepted = () => process.exit(41);
        if (mode === 'crash-before')
            provider.submit = () => process.exit(42);
        await operations.dispatch(id, { inputId: 'file-0', inputHash: 'a'.repeat(64) }, key);
    }
}
finally {
    provider.close();
    db.close();
}
