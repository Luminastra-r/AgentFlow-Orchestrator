import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ExecutionKernel, EvidenceService, AttemptService, OperationService, ExecutionGate, BudgetService, SqliteExecutionStore, LocalEvidenceFiles, FakeOperationAdapter, FakeAgent, type ExecutionContract, type Project, type Plan, type PlanVersion, type Task, type PricingSnapshot, type BudgetAccount } from '../../src/index.js';
import { fixture } from './helpers.js';
import { FakeClock } from './event-helpers.js';
export function contract(model: boolean, files = 1): ExecutionContract {
    return {
        expectedOperationTypes: ['AGENT_DISPATCH', model ? 'MODEL_INVOCATION' : 'FILE_PROCESSING'], requiredOperationTypes: ['AGENT_DISPATCH', model ? 'MODEL_INVOCATION' : 'FILE_PROCESSING'],
        minimumSuccessfulOperations: { AGENT_DISPATCH: 1, [model ? 'MODEL_INVOCATION' : 'FILE_PROCESSING']: files }, maximumOperationCount: files + 1,
        requiredEvidenceTypes: ['FILE_ARTIFACT', 'FILE_MANIFEST', 'TEST_REPORT', ...(model ? ['MODEL_INVOCATION_RECORD', 'MODEL_USAGE_RECORD'] : [])], expectedOutputCount: files,
        completionConditions: { requireTests: true, requireInputOutputMapping: true, requireSettledCosts: true },
    };
}
export function planSnapshot(c: ExecutionContract) { return { requirements: ['R1'], tasks: [{ key: 'files', title: 'Process input files', requirementIds: ['R1'], expectedOutputs: ['processed files'], requiredChecks: ['test'], reviewerRequired: false, executionContract: c }], dependencies: [], milestones: [] }; }
export interface ExecutionFixture extends ReturnType<typeof fixture> {
    clock: FakeClock;
    store: SqliteExecutionStore;
    kernel: ExecutionKernel;
    files: LocalEvidenceFiles;
    evidence: EvidenceService;
    attempts: AttemptService;
    operations: OperationService;
    budget: BudgetService;
    gate: ExecutionGate;
    adapter: FakeOperationAdapter;
    agent: FakeAgent;
    project: Project;
    plan: Plan;
    version: PlanVersion;
    task: Task;
    price: PricingSnapshot;
    account: BudgetAccount;
}
export function executionFixture(t: TestContext, options: {
    model?: boolean;
    files?: number;
    limit?: number;
    idempotent?: boolean;
    query?: boolean;
} = {}): ExecutionFixture {
    const f = fixture(t), clock = new FakeClock(), store = new SqliteExecutionStore(f.db), kernel = new ExecutionKernel(store, clock), files = new LocalEvidenceFiles(`${f.path}.evidence`);
    const evidence = new EvidenceService(kernel, files), attempts = new AttemptService(kernel, evidence), budget = new BudgetService(kernel, evidence);
    const adapter = new FakeOperationAdapter(join(f.directory, 'provider.db'), { idempotentSubmit: options.idempotent ?? true, query: options.query ?? true });
    t.after(() => adapter.close());
    const operations = new OperationService(kernel, evidence, budget, [adapter]), gate = new ExecutionGate(kernel, evidence, attempts), agent = new FakeAgent(attempts, operations, budget, evidence, gate, adapter);
    const project = f.core.createProject({ name: 'Execution', repositoryPath: join(f.directory, 'input') }, 'execution-project'), plan = f.core.createPlan(project.id, 'Execution plan', 'execution-plan');
    const c = contract(options.model ?? false, options.files ?? 1), input = join(f.directory, 'input');
    mkdirSync(input);
    c.inputManifest = Array.from({ length: options.files ?? 1 }, (_, i) => { const id = `file-${i}`, content = Buffer.from(`input file ${i}`); writeFileSync(join(input, `${id}.txt`), content); return { id, contentHash: files.hash(content) }; });
    if (options.files === 30)
        c.processingCounts = { files: 30, segments: 160, fragments: 759 };
    const version = f.core.createVersion(plan.id, null, planSnapshot(c), 'execution-v1');
    f.core.approveVersion(version.id, 1, version.contentHash, 'test owner', 'execution-approve');
    f.core.activateVersion(version.id, null, 'execution-active');
    f.core.refreshReadiness(version.id, 'execution-ready');
    const task = f.core.tasks(version.id)[0];
    if (!task)
        throw Error('Task missing');
    const price = budget.createPricing({ provider: adapter.provider, modelId: 'fake-model', currency: 'USD', unitsPerCurrency: 1000000, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0, tokensPerPriceUnit: 1, effectiveAt: clock.now(), pricingVersion: 'v1' }, 'price');
    const account = budget.createAccount({ projectId: project.id, scope: 'PROJECT', scopeId: project.id, parentId: null, currency: 'USD', unitsPerCurrency: 1000000, hardLimit: options.limit ?? 100000, reservationLimit: options.limit ?? 100000, warningThresholdBps: 8000, unknownCostPolicy: 'BLOCK_NEW' }, 'project-budget');
    return { ...f, clock, store, kernel, files, evidence, attempts, operations, budget, gate, adapter, agent, project, plan, version, task, price, account };
}
