import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE4C21_BASE_URL, PHASE4C21_CREDENTIAL_ENV, PHASE4C21_MODEL, PHASE4C21_PROVIDER, setupPhase4C21 } from '../fixtures/phase4c21-setup.js';

const enabled = process.env.PHASE4C21_MODELSCOPE === '1' && !!process.env.MODELSCOPE_API_KEY;
const DSH_ENTRY = resolve(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');

type HostResult = {
  dshVersion: string; mode: string; hostScope: string; formal: string;
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  gates: { attemptId: string; status: string; acceptanceId: string | null; reasons: string[] }[];
  attempts: { taskKey: string; status: string; generation: number }[];
  operations: { type: string; provider: string; status: string; dispatchCount: number }[];
  sessions: { status: string; workspaceAlias: string; externalSessionId: string | null }[];
  dshUsage: { usage: { status: string; events_with_usage: number; usage: { inputTokens: number; outputTokens: number } | null; provider_request_id: null } }[];
  provider: { route: string; model: string; baseUrl: string; patchSha256: string; freeTierAttestation: string; providerRequestIdAvailable: boolean };
  permissions: { decision: { tool_name: string; tool_kind: string; outcome: string; path: string | null }; permission_context: { ordering: string } }[];
  toolEvents: { title?: string; status?: string; sessionUpdate: string }[];
  artifacts: { source: { name: string; observedHash: string } | null; valid: boolean }[];
  collectionErrors: unknown[];
  testReports: { valid: boolean; content: { checkId?: string; passed?: boolean; exitCode?: number } }[];
  worktrees: { path: string; baseCommit: string }[];
  worktreeDiff: { changed: string[]; outside: string[]; patch: string } | null;
  fenceRows: { identity: string; state: string; owner: string }[];
  integration: { state: string; formalStatus: string; gates: { gate: string; status: string }[] } | null;
};

test('real ModelScope Qwen builder completes the pre-registered Task through the formal Host and Task Gate', { skip: enabled ? false : 'PHASE4C21_MODELSCOPE and MODELSCOPE_API_KEY are not set', timeout: 900000 }, async () => {
  const setup = await setupPhase4C21();
  const configPath = join(setup.directory, 'phase4c21-host.json'), resultPath = join(setup.directory, 'phase4c21-result.json');
  writeFileSync(configPath, JSON.stringify({
    channel: 'FREE_PROVIDER_TEST',
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', roles: setup.roles, budgets: setup.budgets,
    worktrees: { repositoryRoot: setup.repoRoot, root: setup.worktreesRoot, baseCommit: setup.baseCommit, expectedPathsByTask: { math: ['src/math.ts'] } },
    integration: setup.integration, formal: { contract: setup.contract, coverage: setup.coverage, policy: setup.policy },
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 3, maxAttemptsPerTask: 2 },
    maxConcurrentTasks: 1, reviewModeByTask: { math: 'pass' }, timeoutMs: 780000, resultPath,
    runtime: { executable: process.execPath, entry: DSH_ENTRY, dshHome: setup.dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 },
    freeProvider: {
      patchPath: join(setup.directory, 'acp-modelscope-4c21.patch.yml'), route: PHASE4C21_PROVIDER, model: PHASE4C21_MODEL, baseUrl: PHASE4C21_BASE_URL,
      credentialEnv: PHASE4C21_CREDENTIAL_ENV, maxProviderRequests: 16, concurrencyLimit: 1,
      freeTierAttestationReference: 'USER_PROVIDED_TEMPORARY_MODELSCOPE_FREE_KEY_2026-11-09; documented low concurrency below three',
      approvedBy: 'phase4c2.1-real-model-acceptance', expiresAt: '2026-12-31T00:00:00.000Z',
    },
  }, null, 2));
  const worker = fileURLToPath(new URL('../fixtures/phase4c21-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: 840000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new Error(`PHASE4C21_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as HostResult;
  // Persist only run facts. The credential is never included.
  mkdirSync('.test-data/phase4c21', { recursive: true });
  writeFileSync('.test-data/phase4c21/live-result.json', JSON.stringify(result, null, 2));

  const task = result.tasks.find(item => item.key === 'math');
  assert.equal(task?.status, 'COMPLETED', `Task must be COMPLETED by the original gate; reasons: ${task?.reason ?? ''}`);
  assert.equal(task?.accepted, true, 'Task must carry a real acceptance');
  const gate = result.gates.at(-1);
  assert.equal(gate?.status, 'ACCEPTED', `Original Execution Gate must ACCEPT; reasons: ${gate?.reasons.join('; ') ?? ''}`);
  assert.ok(gate?.acceptanceId, 'Gate must record an acceptance identity');
  assert.equal(result.formal, 'READY_FOR_HUMAN_ACCEPTANCE', 'Project acceptance must reach the human gate');
  assert.equal(result.integration?.state, 'ACCEPTED', 'Integration gate must be accepted');
  assert.equal(result.integration?.formalStatus, 'READY_FOR_HUMAN_ACCEPTANCE');

  assert.equal(result.mode, 'FREE_PROVIDER_TEST');
  assert.equal(result.hostScope, 'VERIFIED', 'Current Host assembly must be verified');
  assert.equal(result.provider.route, PHASE4C21_PROVIDER);
  assert.equal(result.provider.model, PHASE4C21_MODEL);
  assert.equal(result.provider.providerRequestIdAvailable, false, 'Provider request id is unavailable in the DSH path');
  assert.equal(result.dshUsage[0]?.usage.status, 'DSH_RECORDED', 'DSH must record real provider usage');
  assert.ok((result.dshUsage[0]?.usage.usage?.inputTokens ?? 0) >= 1000, 'Real token usage must be recorded by DSH');
  assert.equal(result.dshUsage[0]?.usage.provider_request_id, null);

  assert.ok(result.worktreeDiff && result.worktreeDiff.changed.length > 0, 'The real model must have changed the repository');
  assert.deepEqual(result.worktreeDiff?.changed, ['src/math.ts'], 'Only src/math.ts may change');
  assert.deepEqual(result.worktreeDiff?.outside, []);
  assert.ok((result.worktreeDiff?.patch ?? '').includes('+'), 'A real source diff is required');

  const artifact = result.artifacts.find(item => item.source?.name === 'src/math.ts');
  assert.ok(artifact?.valid, 'Collector must record a valid FILE_ARTIFACT for src/math.ts');
  assert.ok(result.artifacts.every(item => item.source?.name === 'src/math.ts'), 'No unexpected artifacts may be collected');
  assert.ok(result.testReports.some(report => report.content.checkId?.startsWith('math-test-v1-') && report.content.passed === true && report.content.exitCode === 0), 'Pinned test must pass with exit 0');
  assert.equal(result.collectionErrors.length === 0 || !result.collectionErrors.some(error => JSON.stringify(error).includes('source output')), true, 'No expected-source collection error is allowed');

  assert.ok(result.sessions.length > 0 && result.sessions.every(session => session.status === 'CLOSED'), 'Every DSH Session must be confirmed CLOSED');
  const writerFences = result.fenceRows.filter(row => row.owner.startsWith('agent-writer'));
  assert.ok(writerFences.length > 0 && writerFences.every(row => row.state === 'RELEASED'), `Writer fences must be released: ${JSON.stringify(result.fenceRows)}`);
  assert.ok(!result.fenceRows.some(row => row.state === 'QUARANTINED'), 'No fence may stay quarantined after a successful run');
  assert.ok(result.operations.every(operation => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(operation.status)), 'No unresolved operation is allowed');
  assert.ok(!result.operations.some(operation => operation.status === 'UNKNOWN'));

  const writes = result.permissions.filter(item => item.decision.tool_kind === 'WRITE_FILE');
  assert.ok(writes.length > 0, 'A real write permission decision is required');
  assert.ok(writes.every(item => item.decision.outcome === 'allow_once'), `Write decisions must be allowed: ${JSON.stringify(writes)}`);
  assert.ok(writes.every(item => item.permission_context.ordering === 'TOOL_UPDATE_BEFORE_PERMISSION'), 'Permission must follow observed tool metadata and precede the side effect');
  assert.ok(writes.every(item => item.decision.path === null || item.decision.path.replace(/\\/g, '/').endsWith('/src/math.ts')), 'Every write decision must target src/math.ts');
  assert.ok(!result.permissions.some(item => ['EXECUTE_COMMAND', 'NETWORK'].includes(item.decision.tool_kind) && item.decision.outcome === 'allow_once'), 'Shell and network tools must never be authorized');
  assert.ok(result.toolEvents.every(event => !event.title || event.status !== 'completed' || ['glob', 'read', 'edit'].includes(event.title)), `Only approved tools may complete: ${JSON.stringify(result.toolEvents.map(event => event.title))}`);
  setup.close();
});
