import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupPhase4C21 } from '../fixtures/phase4c21-setup.js';

const DSH_ENTRY = resolve(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');
const LOCAL_OPAQUE = '["deepseek-official","deepseek-flash"]';

type HostResult = {
  mode: string; formal: string; hostScope: string;
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  gates: { status: string; acceptanceId: string | null; reasons: string[] }[];
  sessions: { status: string }[];
  artifacts: { source: { name: string } | null; valid: boolean }[];
  collectionErrors: unknown[];
  testReports: { content: { checkId?: string; passed?: boolean; exitCode?: number } }[];
  worktreeDiff: { changed: string[]; outside: string[] } | null;
  fenceRows: { state: string; owner: string }[];
  operations: { status: string }[];
  permissions: { decision: { tool_kind: string; outcome: string; path: string | null }; permission_context: { ordering: string } }[];
  integration: { state: string; formalStatus: string } | null;
  dshUsage: { usage: { status: string } }[];
};

test('local deterministic provider smoke: the same formal Host, collector, gate and acceptance chain', { timeout: 600000 }, async () => {
  const setup = await setupPhase4C21({ builderModel: LOCAL_OPAQUE });
  const configPath = join(setup.directory, 'phase4c21-local-host.json'), resultPath = join(setup.directory, 'phase4c21-local-result.json');
  writeFileSync(configPath, JSON.stringify({
    channel: 'LOCAL_PROVIDER_TEST',
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', roles: setup.roles, budgets: setup.budgets,
    worktrees: { repositoryRoot: setup.repoRoot, root: setup.worktreesRoot, baseCommit: setup.baseCommit, expectedPathsByTask: { math: ['src/math.ts'] } },
    integration: setup.integration, formal: { contract: setup.contract, coverage: setup.coverage, policy: setup.policy },
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 3, maxAttemptsPerTask: 2 },
    maxConcurrentTasks: 1, reviewModeByTask: { math: 'pass' }, timeoutMs: 180000, resultPath,
    runtime: { executable: process.execPath, entry: DSH_ENTRY, dshHome: setup.dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 },
    localProvider: { patchPath: join(setup.directory, 'acp-local-4c21.patch.yml'), maxProviderRequests: 16 },
  }, null, 2));
  const worker = fileURLToPath(new URL('../fixtures/phase4c21-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new Error(`PHASE4C21_LOCAL_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as HostResult;
  assert.equal(result.mode, 'LOCAL_PROVIDER_TEST');
  const task = result.tasks.find(item => item.key === 'math');
  assert.equal(task?.status, 'COMPLETED', `task must complete: ${task?.reason ?? ''}`);
  assert.equal(task?.accepted, true);
  assert.equal(result.gates.at(-1)?.status, 'ACCEPTED', `gate reasons: ${result.gates.at(-1)?.reasons.join('; ')}`);
  assert.equal(result.formal, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(result.integration?.state, 'ACCEPTED');
  assert.deepEqual(result.worktreeDiff?.changed, ['src/math.ts']);
  assert.deepEqual(result.worktreeDiff?.outside, []);
  assert.ok(result.artifacts.some(item => item.valid && item.source?.name === 'src/math.ts'));
  assert.ok(!result.collectionErrors.some(error => JSON.stringify(error).includes('source output')));
  assert.ok(result.testReports.some(report => report.content.checkId?.startsWith('math-test-v1-') && report.content.passed === true));
  assert.ok(result.sessions.every(session => session.status === 'CLOSED'));
  const writerFences = result.fenceRows.filter(row => row.owner.startsWith('agent-writer'));
  assert.ok(writerFences.length > 0 && writerFences.every(row => row.state === 'RELEASED'), `writer fences must be released: ${JSON.stringify(result.fenceRows)}`);
  assert.ok(!result.fenceRows.some(row => row.state === 'QUARANTINED'), 'no fence may stay quarantined after a successful run');
  assert.ok(result.operations.every(operation => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(operation.status)));
  assert.ok(result.permissions.some(item => item.decision.tool_kind === 'WRITE_FILE' && item.decision.outcome === 'allow_once' && item.permission_context.ordering === 'TOOL_UPDATE_BEFORE_PERMISSION'));
  setup.close();
});
