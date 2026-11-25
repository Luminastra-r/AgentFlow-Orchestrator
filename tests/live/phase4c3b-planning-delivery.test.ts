import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE4C3B_BASE_URL, PHASE4C3B_BASELINE, PHASE4C3B_CREDENTIAL_ENV, PHASE4C3B_MODEL, PHASE4C3B_PROVIDER, PHASE4C3B_WRITABLE, setupPhase4C3B } from '../fixtures/phase4c3b-setup.js';

const enabled = process.env.PHASE4C3B_MODELSCOPE === '1' && !!process.env.MODELSCOPE_API_KEY;
const DSH_ENTRY = join(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');

type EgressResult = { type: string; valid: boolean; content: Record<string, unknown> };
type HostResult = {
  dshVersion: string; mode: string; hostScope: string; formal: string;
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  gates: { status: string; acceptanceId: string | null; reasons: string[] }[];
  attempts: { taskKey: string | null; status: string; generation: number }[];
  runStatus: { planning: { mode: string; planReuses: number; planningPasses: number; pmInvocations: number; plannerInvocations: number }; progress: { evaluated: number; noProgressDetected: number }; repairsIssued: number };
  operations: { type: string; provider: string; status: string; attemptId: string }[];
  sessions: { status: string; workspaceAlias: string }[];
  egress: { state: string; requests: number; rejections: number; unknowns: number; budget_policy: string; issued_credentials: number; last_rejection: unknown } | null;
  egressRecords: EgressResult[];
  artifacts: { taskId: string; source: { name: string; observedHash: string } | null; valid: boolean }[];
  collectionErrors: unknown[];
  testReports: { valid: boolean; content: { checkId?: string; passed?: boolean; exitCode?: number } }[];
  planReuse: { taskKey?: string }[];
  worktreeDiffs: { taskKey: string; changed: string[]; outside: string[] }[];
  integrationFiles: string[];
  integration: { state: string; formalStatus: string } | null;
  fenceRows: { state: string; owner: string }[];
  budgetLedger: number;
};

test('one approved start delivers the model-planned tags and export increment with real Qwen', { skip: enabled ? false : 'PHASE4C3B_MODELSCOPE and MODELSCOPE_API_KEY are not set', timeout: 2700000 }, async () => {
  const setup = await setupPhase4C3B();
  // A. The approved plan really came from the model and passed deterministic review.
  assert.equal(setup.planning.provider, PHASE4C3B_PROVIDER);
  assert.equal(setup.planning.model, PHASE4C3B_MODEL);
  assert.equal(setup.planning.usageSource, 'PROVIDER_RESPONSE', 'the real Planner call must report provider usage');
  assert.ok((setup.planning.usage?.inputTokens ?? 0) > 0 && (setup.planning.usage?.outputTokens ?? 0) > 0, JSON.stringify(setup.planning.usage));
  assert.ok(setup.taskKeys.length >= 1 && setup.taskKeys.length <= 8, `unreasonable task count: ${setup.taskKeys.length}`);
  assert.equal(setup.planning.warnings.length, 0);
  assert.match(setup.planning.approvalActor, /^human:/);
  // The Planner's real request is now a Project-level Operation with its own
  // reservation and ledger rows, not a Task or Attempt.
  const accounting = setup.planningAccounting;
  assert.equal(accounting.operations.length, setup.planning.revisions + 1, JSON.stringify(accounting.operations));
  assert.ok(accounting.operations.every(operation => operation.projectId === setup.projectId && operation.attemptId === null && operation.status === 'SUCCEEDED'));
  assert.ok(accounting.operations.every(operation => operation.provider === PHASE4C3B_PROVIDER && operation.modelId === PHASE4C3B_MODEL));
  assert.equal(accounting.reservation?.status, 'SETTLED');
  assert.deepEqual(accounting.ledger.map(entry => entry.kind).sort(), ['RESERVE', 'SETTLE']);
  assert.ok(accounting.ledger.every(entry => entry.roleId === 'planner' && entry.taskId === null && entry.attemptId === null));
  assert.ok(accounting.ledger.find(entry => entry.kind === 'SETTLE')?.actualCost !== null);
  assert.ok(accounting.evidenceTypes.includes('MODEL_USAGE_RECORD') && accounting.evidenceTypes.includes('PLANNING_MODEL_RESPONSE'));

  const configPath = join(setup.directory, 'phase4c3b-host.json'), resultPath = join(setup.directory, 'phase4c3b-result.json');
  writeFileSync(configPath, JSON.stringify({
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', roles: setup.roles, budgets: setup.budgets,
    worktrees: setup.worktrees, integration: setup.integration, formal: { contract: setup.contract, coverage: setup.coverage, policy: setup.policy },
    repair: { maxRepairsPerTask: 3, maxRepairsPerRun: 8, maxAttemptsPerTask: 3 },
    planning: { mode: 'APPROVED_PLAN_REUSE', replanFromGeneration: 3 },
    maxConcurrentTasks: 1, workerMode: 'SESSION_PROCESS', reviewModeByTask: Object.fromEntries(setup.taskKeys.map(key => [key, 'pass'])),
    timeoutMs: 2400000, resultPath,
    runtime: { executable: process.execPath, entry: DSH_ENTRY, dshHome: setup.dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 },
    freeProvider: {
      patchPath: join(setup.directory, 'acp-egress-modelscope.patch.yml'), route: PHASE4C3B_PROVIDER, model: PHASE4C3B_MODEL, baseUrl: PHASE4C3B_BASE_URL,
      credentialEnv: PHASE4C3B_CREDENTIAL_ENV, approvedBy: 'phase4c3b-model-planned', expiresAt: '2026-12-31T00:00:00.000Z',
      freeTierAttestationReference: 'USER_PROVIDED_TEMPORARY_MODELSCOPE_FREE_KEY; single-flight low concurrency',
    },
    egress: {
      upstreamOrigin: 'https://api-inference.modelscope.cn', protocol: 'openai-completions', budgetPolicy: 'MONITOR_ONLY', retryMaxAttempts: 0,
      limits: { maxProviderRequestsPerPrompt: 64, maxProviderRequestsPerAttempt: 64, maxProviderRequestsPerTask: 64, maxProviderRequestsPerRun: 256, maxOutputTokensPerRequest: 16384 },
    },
  }, null, 2));
  const worker = fileURLToPath(new URL('../fixtures/phase4c3a-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: 2640000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new Error(`PHASE4C3B_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as HostResult;
  mkdirSync('.test-data/phase4c3b', { recursive: true });
  writeFileSync('.test-data/phase4c3b/live-result.json', JSON.stringify({ planning: setup.planning, planningAccounting: setup.planningAccounting, proposal: setup.proposal, result }, null, 2));

  // F/G. One start, every Task gate accepted, integration and project accepted.
  for (const key of setup.taskKeys) {
    const task = result.tasks.find(item => item.key === key);
    assert.equal(task?.status, 'COMPLETED', `Task ${key} must be COMPLETED: ${task?.reason ?? ''}`);
    assert.equal(task?.accepted, true, `Task ${key} must be accepted`);
  }
  assert.equal(result.formal, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(result.integration?.state, 'ACCEPTED');
  assert.equal(result.gates.filter(gate => gate.status === 'ACCEPTED').length >= setup.taskKeys.length, true, JSON.stringify(result.gates));

  // The approved plan drove the Builder directly; PM/Planner were not re-run.
  assert.equal(result.runStatus.planning.mode, 'APPROVED_PLAN_REUSE');
  assert.equal(result.runStatus.planning.planReuses, setup.taskKeys.length);
  assert.equal(result.runStatus.planning.pmInvocations, 0);
  assert.equal(result.runStatus.planning.plannerInvocations, 0);
  assert.equal(result.planReuse.length, setup.taskKeys.length);

  // Every provider request traversed the Host gateway and stayed inside its Attempt.
  assert.ok(result.egress, 'the Host must expose its egress gateway');
  assert.equal(result.egress?.state, 'LISTENING');
  assert.ok((result.egress?.requests ?? 0) >= setup.taskKeys.length);
  assert.equal(result.egress?.rejections, 0, JSON.stringify(result.egress?.last_rejection));
  assert.equal(result.egress?.unknowns, 0);
  assert.equal(result.egress?.issued_credentials, 0, 'per-Session credentials are revoked after Session close');
  const requests = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_REQUEST');
  const outcomes = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_RESULT');
  assert.equal(requests.length, result.egress?.requests);
  assert.equal(outcomes.length, requests.length);
  assert.ok(requests.every(record => record.valid));
  assert.ok(outcomes.every(record => record.content.usage_source === 'PROVIDER_RESPONSE'), 'every Host-gateway request carries provider usage');
  assert.ok(outcomes.every(record => record.content.settlement_status === 'SETTLED'));

  // Real edits inside the approved scope, real protected suites, unchanged tests.
  const changed = result.worktreeDiffs.flatMap(diff => diff.changed);
  assert.ok(changed.length >= 2, JSON.stringify(result.worktreeDiffs));
  assert.ok(result.worktreeDiffs.every(diff => diff.outside.length === 0), JSON.stringify(result.worktreeDiffs));
  for (const path of Object.keys(PHASE4C3B_BASELINE).filter(name => name.startsWith('tests/'))) {
    assert.equal(readFileSync(join(setup.integrationRoot, path), 'utf8'), PHASE4C3B_BASELINE[path], `${path} must remain byte-identical`);
  }
  for (const path of PHASE4C3B_WRITABLE) assert.ok(result.integrationFiles.includes(path), `integrated tree lacks ${path}`);
  assert.ok(result.testReports.some(report => report.content.passed === true && report.content.exitCode === 0));
  assert.deepEqual(result.collectionErrors, []);

  // Session / fence / progress invariants.
  assert.ok(result.sessions.length >= setup.taskKeys.length && result.sessions.every(session => session.status === 'CLOSED'));
  const writerFences = result.fenceRows.filter(row => row.owner.startsWith('agent-writer'));
  assert.ok(writerFences.length > 0 && writerFences.every(row => row.state === 'RELEASED'));
  assert.ok(result.operations.every(operation => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(operation.status)));
  assert.ok(!result.operations.some(operation => operation.status === 'UNKNOWN'));
  assert.equal(result.runStatus.progress.noProgressDetected, 0);
  setup.close();
});
