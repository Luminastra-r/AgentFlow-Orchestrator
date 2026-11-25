import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE4C3A_BASE_URL, PHASE4C3A_CREDENTIAL_ENV, PHASE4C3A_MODEL, PHASE4C3A_PROVIDER, setupPhase4C3A } from '../fixtures/phase4c3a-setup.js';

const enabled = process.env.PHASE4C3A_MODELSCOPE === '1' && !!process.env.MODELSCOPE_API_KEY;
const DSH_ENTRY = join(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');

type EgressResult = { type: string; valid: boolean; content: Record<string, unknown> };
type HostResult = {
  dshVersion: string; mode: string; hostScope: string; formal: string;
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  gates: { status: string; acceptanceId: string | null; reasons: string[] }[];
  attempts: { taskKey: string | null; status: string; generation: number }[];
  runStatus: { planning: { mode: string; planReuses: number; planningPasses: number; pmInvocations: number; plannerInvocations: number }; repairsIssued: number };
  operations: { type: string; provider: string; status: string }[];
  sessions: { status: string }[];
  dshUsage: { usage: { status: string; events_with_usage: number; usage: { inputTokens: number; outputTokens: number } | null } }[];
  egress: { state: string; requests: number; rejections: number; unknowns: number; budget_policy: string; enforcement: Record<string, string> } | null;
  egressRecords: EgressResult[];
  permissions: { decision: { tool_kind: string; outcome: string; path: string | null }; permission_context: { ordering: string } }[];
  artifacts: { taskId: string; source: { name: string; observedHash: string } | null; valid: boolean }[];
  collectionErrors: unknown[];
  testReports: { valid: boolean; content: { checkId?: string; passed?: boolean; exitCode?: number } }[];
  planReuse: { taskKey?: string; reason?: string }[];
  worktreeDiffs: { taskKey: string; changed: string[]; outside: string[] }[];
  integrationFiles: string[];
  integration: { state: string; formalStatus: string } | null;
  fenceRows: { state: string; owner: string }[];
  budgetLedger: number;
};

test('one approved start delivers a multi-file feature with real Qwen through the Host egress gateway', { skip: enabled ? false : 'PHASE4C3A_MODELSCOPE and MODELSCOPE_API_KEY are not set', timeout: 2400000 }, async () => {
  const setup = await setupPhase4C3A();
  assert.equal(setup.granularity.ok, true, `the approved plan must have real delivery value: ${setup.granularity.violations.join('; ')}`);
  const configPath = join(setup.directory, 'phase4c3a-host.json'), resultPath = join(setup.directory, 'phase4c3a-result.json');
  writeFileSync(configPath, JSON.stringify({
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', roles: setup.roles, budgets: setup.budgets,
    worktrees: setup.worktrees, integration: setup.integration, formal: { contract: setup.contract, coverage: setup.coverage, policy: setup.policy },
    repair: { maxRepairsPerTask: 3, maxRepairsPerRun: 8, maxAttemptsPerTask: 3 },
    planning: { mode: 'APPROVED_PLAN_REUSE', replanFromGeneration: 3 },
    maxConcurrentTasks: 1, reviewModeByTask: { core: 'pass', cli: 'pass' }, timeoutMs: 2100000, resultPath,
    runtime: { executable: process.execPath, entry: DSH_ENTRY, dshHome: setup.dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 },
    freeProvider: {
      patchPath: join(setup.directory, 'acp-egress-modelscope.patch.yml'), route: PHASE4C3A_PROVIDER, model: PHASE4C3A_MODEL, baseUrl: PHASE4C3A_BASE_URL,
      credentialEnv: PHASE4C3A_CREDENTIAL_ENV, approvedBy: 'phase4c3a-quality-first', expiresAt: '2026-12-31T00:00:00.000Z',
      freeTierAttestationReference: 'USER_PROVIDED_TEMPORARY_MODELSCOPE_FREE_KEY; single-flight low concurrency',
    },
    egress: {
      upstreamOrigin: 'https://api-inference.modelscope.cn', protocol: 'openai-completions', budgetPolicy: 'MONITOR_ONLY', retryMaxAttempts: 0,
      limits: { maxProviderRequestsPerPrompt: 64, maxProviderRequestsPerAttempt: 64, maxProviderRequestsPerTask: 64, maxProviderRequestsPerRun: 128, maxOutputTokensPerRequest: 4096 },
    },
  }, null, 2));
  const worker = fileURLToPath(new URL('../fixtures/phase4c3a-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: 2340000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new Error(`PHASE4C3A_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as HostResult;
  mkdirSync('.test-data/phase4c3a', { recursive: true });
  writeFileSync('.test-data/phase4c3a/live-result.json', JSON.stringify(result, null, 2));

  // Formal acceptance of both Tasks and the project.
  for (const key of ['core', 'cli']) {
    const task = result.tasks.find(item => item.key === key);
    assert.equal(task?.status, 'COMPLETED', `Task ${key} must be COMPLETED: ${task?.reason ?? ''}`);
    assert.equal(task?.accepted, true, `Task ${key} must be accepted`);
  }
  assert.equal(result.formal, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(result.integration?.state, 'ACCEPTED');
  assert.equal(result.integration?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(result.gates.filter(gate => gate.status === 'ACCEPTED').length >= 2, true, `both Task gates must accept: ${JSON.stringify(result.gates)}`);

  // The Host-owned gateway carried every Builder provider request.
  assert.ok(result.egress, 'the Host must expose its egress gateway');
  assert.equal(result.egress?.state, 'LISTENING', 'the Host gateway was listening for the whole run');
  assert.ok((result.egress?.requests ?? 0) >= 2, 'each Task must issue at least one provider request through the gateway');
  assert.equal(result.egress?.budget_policy, 'MONITOR_ONLY');
  assert.equal(result.egress?.enforcement.max_provider_requests_per_task, 'MONITOR_ONLY');
  assert.equal(result.egress?.enforcement.max_output_tokens_per_request, 'PRE_SEND_ENFORCED');
  const requests = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_REQUEST');
  const outcomes = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_RESULT');
  assert.equal(requests.length, result.egress?.requests);
  assert.equal(outcomes.length, requests.length);
  assert.ok(requests.every(record => record.valid));
  const taskByAttempt = new Map(result.attempts.map(attempt => [attempt.taskKey, attempt.status]));
  assert.ok(taskByAttempt.get('core') === 'SUCCEEDED' && taskByAttempt.get('cli') === 'SUCCEEDED');
  const perTask = new Map<string, number>();
  for (const record of requests) perTask.set(String(record.content.task_id), (perTask.get(String(record.content.task_id)) ?? 0) + 1);
  assert.equal(perTask.size, 2, 'provider requests are attributed to both Tasks');
  assert.ok([...perTask.values()].every(count => count >= 1));
  assert.ok(outcomes.every(record => record.content.usage_source === 'PROVIDER_RESPONSE'), 'every request carries provider-reported usage');
  const settled = outcomes.filter(record => record.content.settlement_status === 'SETTLED').length;
  const unknown = outcomes.filter(record => record.content.settlement_status === 'UNKNOWN').length;
  assert.equal(settled + unknown, outcomes.length, 'a reservation is settled or explicitly UNKNOWN, never zeroed');
  assert.equal(unknown, result.egress?.unknowns, 'every UNKNOWN settlement is visible in the gateway status');

  // Quality-first planning: the approved plan was reused, PM/Planner were not re-run per Task.
  assert.equal(result.runStatus.planning.mode, 'APPROVED_PLAN_REUSE');
  assert.equal(result.runStatus.planning.planReuses, 2, 'each Task reused the approved plan');
  assert.equal(result.runStatus.planning.pmInvocations, 0, 'no PM pass was needed for a routine Task');
  assert.equal(result.runStatus.planning.plannerInvocations, 0, 'no Planner pass was needed for a routine Task');
  assert.equal(result.planReuse.length, 2);

  // Real tool use, only approved files, real protected suites.
  assert.ok(result.permissions.some(permission => permission.decision.tool_kind === 'WRITE_FILE' && permission.decision.outcome === 'allow_once'));
  assert.ok(result.permissions.filter(permission => permission.decision.tool_kind === 'WRITE_FILE').every(permission => permission.permission_context.ordering === 'TOOL_UPDATE_BEFORE_PERMISSION'));
  const changed = result.worktreeDiffs.flatMap(diff => diff.changed);
  assert.ok(changed.length >= 2, `real source edits are required: ${JSON.stringify(result.worktreeDiffs)}`);
  assert.ok(result.worktreeDiffs.every(diff => diff.outside.length === 0), `no Task may write outside its approved scope: ${JSON.stringify(result.worktreeDiffs)}`);
  assert.deepEqual([...result.integrationFiles].sort(), ['src/cli.ts', 'src/commands.ts', 'src/model.ts', 'src/store.ts']);
  assert.ok(result.testReports.some(report => report.content.passed === true && report.content.exitCode === 0), 'at least one protected suite passed');
  assert.ok(result.artifacts.filter(artifact => artifact.valid).length >= 4, 'the collector recorded every delivered source file');
  assert.deepEqual(result.collectionErrors, []);

  // Session / fence / usage invariants.
  assert.ok(result.sessions.length >= 2 && result.sessions.every(session => session.status === 'CLOSED'), 'every Builder Session is closed');
  const writerFences = result.fenceRows.filter(row => row.owner.startsWith('agent-writer'));
  assert.ok(writerFences.length > 0 && writerFences.every(row => row.state === 'RELEASED'));
  assert.ok(!result.fenceRows.some(row => row.state === 'QUARANTINED'));
  assert.ok(result.operations.every(operation => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(operation.status)));
  assert.ok(!result.operations.some(operation => operation.status === 'UNKNOWN'));
  const recorded = result.dshUsage[0]?.usage;
  assert.equal(recorded?.status, 'DSH_RECORDED');
  assert.ok((recorded?.usage?.inputTokens ?? 0) > 0 && (recorded?.usage?.outputTokens ?? 0) > 0);
  setup.close();
});
