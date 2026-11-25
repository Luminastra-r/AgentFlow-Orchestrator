import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE4C21_BASE_URL, PHASE4C21_CREDENTIAL_ENV, PHASE4C21_MODEL, PHASE4C21_PROVIDER, setupPhase4C21 } from '../fixtures/phase4c21-setup.js';

const enabled = process.env.PHASE4C22_MODELSCOPE === '1' && !!process.env.MODELSCOPE_API_KEY;
const DSH_ENTRY = resolve(process.cwd(), '.test-data/phase4a/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');

type HostResult = {
  mode: string; formal: string; hostScope: string;
  tasks: { key: string; status: string; accepted: boolean; reason: string | null }[];
  gates: { status: string; acceptanceId: string | null; reasons: string[] }[];
  sessions: { id: string; externalSessionId: string | null; status: string }[];
  dshUsage: { usage: { status: string; events_with_usage: number; usage: { inputTokens: number; outputTokens: number } | null } }[];
  egress: { state: string; requests: number; rejections: number; unknowns: number; enforcement: Record<string, string>; base_url: string | null } | null;
  egressRecords: { type: string; valid: boolean; content: Record<string, unknown> }[];
  operations: { type: string; provider: string; status: string }[];
  artifacts: { source: { name: string; observedHash: string } | null; valid: boolean }[];
  collectionErrors: unknown[];
  testReports: { content: { checkId?: string; passed?: boolean; exitCode?: number } }[];
  worktreeDiff: { changed: string[]; outside: string[]; patch: string } | null;
  fenceRows: { state: string; owner: string }[];
  integration: { state: string; formalStatus: string } | null;
  provider: { patchSha256: string; baseUrl: string; route: string; model: string };
};

test('real ModelScope Qwen reaches the provider only through the AgentFlow egress gateway and still passes the original Task Gate', { skip: enabled ? false : 'PHASE4C22_MODELSCOPE and MODELSCOPE_API_KEY are not set', timeout: 900000 }, async () => {
  const setup = await setupPhase4C21();
  const patchPath = join(setup.directory, 'acp-egress-modelscope.patch.yml'), configPath = join(setup.directory, 'phase4c22-host.json'), resultPath = join(setup.directory, 'phase4c22-result.json');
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
      patchPath, route: PHASE4C21_PROVIDER, model: PHASE4C21_MODEL, baseUrl: PHASE4C21_BASE_URL, credentialEnv: PHASE4C21_CREDENTIAL_ENV,
      maxProviderRequests: 12, concurrencyLimit: 1,
      freeTierAttestationReference: 'USER_PROVIDED_TEMPORARY_MODELSCOPE_FREE_KEY_2026-11-09; egress gateway request-level control',
      approvedBy: 'phase4c2.2-egress-acceptance', expiresAt: '2026-12-31T00:00:00.000Z',
    },
    egress: {
      provider: PHASE4C21_PROVIDER, model: PHASE4C21_MODEL, upstreamOrigin: 'https://api-inference.modelscope.cn', protocol: 'openai-completions',
      credentialEnv: PHASE4C21_CREDENTIAL_ENV, runCredentialEnv: 'AGENTFLOW_EGRESS_KEY', patchPath, retryMaxAttempts: 0,
      limits: { maxProviderRequestsPerPrompt: 8, maxProviderRequestsPerAttempt: 8, maxProviderRequestsPerTask: 10, maxProviderRequestsPerRun: 10, maxOutputTokensPerRequest: 1024 },
      pricing: { inputPrice: 0, outputPrice: 0, cachedInputPrice: 0, unitsPerCurrency: 1000000, pricingVersion: 'phase4c22-free-zero-marginal' },
    },
  }, null, 2));
  const worker = fileURLToPath(new URL('../fixtures/phase4c21-host-process.js', import.meta.url));
  try {
    execFileSync(process.execPath, [worker, configPath], { cwd: setup.directory, encoding: 'utf8', timeout: 840000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new Error(`PHASE4C22_HOST_FAILED: ${(failure.stderr ?? failure.message ?? '').slice(0, 4000)}`);
  }
  const result = JSON.parse(readFileSync(resultPath, 'utf8')) as HostResult;
  mkdirSync('.test-data/phase4c22', { recursive: true });
  writeFileSync('.test-data/phase4c22/live-egress-result.json', JSON.stringify(result, null, 2));

  const task = result.tasks.find(item => item.key === 'math');
  assert.equal(task?.status, 'COMPLETED', `Task must be COMPLETED: ${task?.reason ?? ''}`);
  assert.equal(task?.accepted, true);
  const gate = result.gates.at(-1);
  assert.equal(gate?.status, 'ACCEPTED', `Original gate must accept: ${gate?.reasons.join('; ') ?? ''}`);
  assert.equal(result.formal, 'READY_FOR_HUMAN_ACCEPTANCE');
  assert.equal(result.integration?.state, 'ACCEPTED');
  assert.equal(result.mode, 'FREE_PROVIDER_TEST');
  assert.equal(result.hostScope, 'VERIFIED');

  assert.ok(result.egress, 'the egress gateway must be part of the run');
  assert.equal(result.egress?.state, 'LISTENING');
  assert.ok((result.egress?.requests ?? 0) >= 1, 'at least one provider request traversed the gateway');
  assert.equal(result.egress?.unknowns, 0);
  assert.equal(result.egress?.enforcement.max_provider_requests_per_prompt, 'PRE_SEND_ENFORCED');
  assert.equal(result.egress?.enforcement.max_total_tokens_per_task, 'POST_EXECUTION_BOUNDED');
  assert.equal(result.egress?.enforcement.input_token_amount_ceiling, 'NOT_ENFORCEABLE');

  const requests = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_REQUEST');
  const outcomes = result.egressRecords.filter(record => record.type === 'PROVIDER_EGRESS_RESULT');
  assert.equal(requests.length, result.egress?.requests, 'one durable record per forwarded provider request');
  assert.equal(outcomes.length, requests.length);
  assert.ok(requests.every(record => record.valid), 'every egress request record must be valid evidence');
  const session = result.sessions.find(item => item.externalSessionId);
  assert.ok(session, 'a real DSH session must exist');
  assert.ok(requests.some(record => record.content.dsh_session_id === session?.externalSessionId), 'the egress record is bound to the real DSH session');
  assert.ok(requests.every(record => typeof record.content.agent_session_id === 'string' && record.content.agent_session_id.length > 0), 'every request is bound to the AgentFlow session');
  assert.ok(outcomes.every(record => record.content.usage_source === 'PROVIDER_RESPONSE' && record.content.usage_status === 'REPORTED'), 'real provider usage must be reported for every request');
  assert.ok(outcomes.every(record => record.content.settlement_status === 'SETTLED'), 'each request settles its own reservation');
  assert.ok(outcomes.some(record => typeof record.content.provider_request_id === 'string' && record.content.provider_request_id.length > 0), 'a real provider request id is captured when present');

  const egressOperations = result.operations.filter(operation => operation.provider === PHASE4C21_PROVIDER);
  assert.equal(egressOperations.length, result.egress?.requests);
  assert.ok(egressOperations.every(operation => operation.status === 'SUCCEEDED'));
  const usage = result.dshUsage[0]?.usage;
  assert.equal(usage?.status, 'DSH_RECORDED');
  assert.equal(usage?.events_with_usage, result.egress?.requests, 'DSH-log assistant usage records must match gateway requests for a retry-free run');
  assert.ok((usage?.usage?.inputTokens ?? 0) > 1000);

  assert.deepEqual(result.worktreeDiff?.changed, ['src/math.ts']);
  assert.deepEqual(result.worktreeDiff?.outside, []);
  assert.ok(result.artifacts.some(artifact => artifact.valid && artifact.source?.name === 'src/math.ts'));
  assert.ok(result.testReports.some(report => report.content.checkId?.startsWith('math-test-v1-') && report.content.passed === true && report.content.exitCode === 0));
  assert.ok(result.sessions.every(item => item.status === 'CLOSED'));
  const writerFences = result.fenceRows.filter(row => row.owner.startsWith('agent-writer'));
  assert.ok(writerFences.length > 0 && writerFences.every(row => row.state === 'RELEASED'));
  assert.ok(!result.fenceRows.some(row => row.state === 'QUARANTINED'));

  const patch = readFileSync(patchPath, 'utf8');
  assert.ok(!patch.includes('ms-'), 'the real provider key is never written into the overlay');
  assert.match(patch, /apiKeyEnv: AGENTFLOW_EGRESS_KEY/);
  assert.match(patch, /baseURL: http:\/\/127\.0\.0\.1:\d+\/v1/);
  assert.match(patch, /x-agentflow-egress-run/);
  setup.close();
});
