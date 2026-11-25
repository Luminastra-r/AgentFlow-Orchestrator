import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupPhase4C21 } from '../fixtures/phase4c21-setup.js';

const DSH_ENTRY = resolve(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');
const LOCAL_OPAQUE = '["deepseek-official","deepseek-flash"]';

type HostResult = {
  mode: string; formal: string; hostScope: string;
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  gates: { status: string; acceptanceId: string | null; reasons: string[] }[];
  sessions: { id: string; externalSessionId: string | null; status: string }[];
  dispatches: { id: string; sessionId: string; status: string; result: string | null; summary: string | null; operationId: string; taskId: string }[];
  artifacts: { source: { name: string } | null; valid: boolean }[];
  collectionErrors: unknown[];
  testReports: { content: { checkId?: string; passed?: boolean } }[];
  worktreeDiff: { changed: string[]; outside: string[] } | null;
  operations: { status: string; operationType?: string }[];
  permissions: { decision: { tool_kind: string; outcome: string } }[];
  integration: { state: string; formalStatus: string } | null;
  runStatus: { continuation: { rounds: number; stalled: number; lastStopReason: string | null } };
  provider: { localBuilderRequests: { index: number; phase: string; tool_result_count: number }[] };
};

test('C1 real DSH: a deterministic max_tokens turn continues in the same Session and the original Task Gate accepts', { skip: existsSync(DSH_ENTRY) ? false : 'DSH runtime is not installed', timeout: 600000 }, async () => {
  const setup = await setupPhase4C21({ builderModel: LOCAL_OPAQUE });
  const configPath = join(setup.directory, 'phase4c3c-c1-host.json'), resultPath = join(setup.directory, 'phase4c3c-c1-result.json');
  writeFileSync(configPath, JSON.stringify({
    channel: 'LOCAL_PROVIDER_TEST',
    dbPath: setup.dbPath, directory: setup.directory, evidenceRoot: setup.evidenceRoot, workspaceRoot: setup.workspaceRoot,
    projectId: setup.projectId, planId: setup.planId, workspaceAlias: 'closure', roles: setup.roles, budgets: setup.budgets,
    worktrees: { repositoryRoot: setup.repoRoot, root: setup.worktreesRoot, baseCommit: setup.baseCommit, expectedPathsByTask: { math: ['src/math.ts'] } },
    integration: setup.integration, formal: { contract: setup.contract, coverage: setup.coverage, policy: setup.policy },
    repair: { maxRepairsPerTask: 1, maxRepairsPerRun: 3, maxAttemptsPerTask: 2 },
    maxConcurrentTasks: 1, reviewModeByTask: { math: 'pass' }, timeoutMs: 300000, resultPath,
    runtime: { executable: process.execPath, entry: DSH_ENTRY, dshHome: setup.dshHome, profile: 'acp' as const, permissionMode: 'read-only' as const, expectedVersion: '0.2.2-rc.1', versionProbeMs: 10000 },
    localProvider: { patchPath: join(setup.directory, 'acp-local-4c3c-c1.patch.yml'), maxProviderRequests: 16, truncateFirstTurn: true },
  }, null, 2));
  const worker = fileURLToPath(new URL('../fixtures/phase4c21-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: 420000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new Error(`PHASE4C3C_C1_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as HostResult;
  setup.close();

  // The Task is only complete because the second, continued turn finished it.
  const task = result.tasks.find(item => item.key === 'math');
  assert.equal(task?.status, 'COMPLETED', `task must complete: ${task?.reason ?? ''}`);
  assert.equal(task?.accepted, true);
  assert.equal(result.gates.at(-1)?.status, 'ACCEPTED', `gate reasons: ${result.gates.at(-1)?.reasons.join('; ')}`);
  assert.equal(result.formal, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(result.integration?.state, 'ACCEPTED');

  // Exactly one Builder Session. The max_tokens turn and its continuation are
  // two dispatches of that one Session, not a new Session or a new Attempt.
  assert.equal(result.sessions.length, 1, JSON.stringify(result.sessions));
  const [session] = result.sessions;
  assert.ok(session?.externalSessionId, 'the real DSH Session id must be recorded');
  assert.equal(session?.status, 'CLOSED');
  const builderDispatches = result.dispatches;
  assert.equal(builderDispatches.length, 2, JSON.stringify(builderDispatches));
  assert.ok(builderDispatches.every(item => item.sessionId === session!.id), 'both turns must share the same Session');
  assert.match(builderDispatches[0]!.summary ?? '', /max_tokens/, 'the first turn must end at the model output limit');
  assert.match(builderDispatches[1]!.summary ?? '', /end_turn/, 'the continuation turn must finish normally');

  // The continued work is real: the provider was asked again inside the same
  // prompt lifecycle, the edit landed, and the pinned tests passed.
  const phases = result.provider.localBuilderRequests.map(item => item.phase);
  assert.deepEqual(phases, ['truncated', 'read', 'edit', 'final'], JSON.stringify(result.provider.localBuilderRequests));
  assert.deepEqual(result.worktreeDiff?.changed, ['src/math.ts']);
  assert.deepEqual(result.worktreeDiff?.outside, []);
  assert.ok(result.artifacts.some(item => item.valid && item.source?.name === 'src/math.ts'));
  assert.ok(!result.collectionErrors.some(error => JSON.stringify(error).includes('source output')));
  assert.ok(result.testReports.some(report => report.content.checkId?.startsWith('math-test-v1-') && report.content.passed === true));
  assert.ok(result.permissions.some(item => item.decision.tool_kind === 'WRITE_FILE' && item.decision.outcome === 'allow_once'));
  assert.ok(result.operations.every(operation => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(operation.status)));
  assert.deepEqual(result.runStatus.continuation, { rounds: 1, stalled: 0, lastStopReason: 'end_turn' });
});
