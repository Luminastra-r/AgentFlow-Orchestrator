import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { AgentFlowConfigSchema, configSkeleton, pathsFor, type AgentFlowConfig } from '../agentflow/config.js';
import { assessAcceptanceFreshness, type RecordedIntegration } from '../agentflow/acceptance-freshness.js';
import { bootstrapProject, planningSession, toAgentFlowState, type BootstrapDeps } from '../application/setup/bootstrap.js';
import { acceptanceMigrations, migrate, openDatabase } from '../infrastructure/persistence/sqlite/database.js';
import { HumanActionService } from '../application/autonomy/coordination.js';
import { currentOperatorIdentity } from '../application/security/operator-identity.js';
import { LocalEvidenceFiles } from '../infrastructure/evidence/local-files.js';
import { ModelSpecSchema, type ModelSpec } from '../host/config.js';
import { applyDelivery, baseline, compileGoal, digest, git, goalPrompt, parseAnswer, snapshot, type Draft } from './goal.js';

const cli = fileURLToPath(new URL('../agentflow-cli.js', import.meta.url));
const connection = ModelSpecSchema.extend({
  providerId: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,64}$/),
  baseUrl: z.url().refine(v => { const u = new URL(v); return u.protocol === 'https:' && !u.search && !u.hash && !u.username && !u.password; }),
  credentialEnv: z.string().regex(/^[A-Z][A-Z_0-9]{0,50}_(?:KEY|TOKEN)$/)
});
const settingsSchema = z.object({
  entry: z.string(), billingAttestation: z.string(), acceptSharedPrincipalRisk: z.boolean(),
  connections: z.array(connection).max(100)
});
type Settings = z.infer<typeof settingsSchema>;
type Models = { planner: ModelSpec; builder: ModelSpec };
type RecordState = {
  id: string; goal: string; models: Models; phase: 'planning' | 'question' | 'draft' | 'starting' | 'active' | 'error' | 'applied';
  updated: string; progress?: string; question?: string; draft?: Draft; previous?: Draft;
  error?: string; pid?: number; history?: string[]; inherited?: string[]; originId?: string;
};
export type CatalogGroup = { id: string; name: string; models: { id: string; name: string }[] };
type HostStatus = {
  pid?: number; state?: string; reason?: string; error?: string; updatedAt?: string; nextWindowAt?: string;
  runStatus?: { lastError?: string; repairsIssued?: number; currentStep?: string }; integration?: RecordedIntegration;
  operations?: { unknown: number }; control?: { action: string };
};
const read = <T>(path: string, initial: T): T => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : initial;
function write(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + '.tmp', JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(path + '.tmp', path);
}
export const modelKey = (s: ModelSpec) => s.providerId + '/' + s.model;
function detectEntry() {
  if (process.env.AGENTFLOW_DSH_ENTRY) return process.env.AGENTFLOW_DSH_ENTRY;
  try {
    const entry = join(dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js');
    if (!entry.includes('app.asar')) return entry;
  } catch { /* The desktop package may only contain an ASAR. */ }
  return '';
}
function alive(pid?: number) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 680);
const command = z.object({
  action: z.enum(['load','status','settings','plan','approve','pause','resume','stop','repair','diff','apply','reset']),
  id: z.string().uuid().optional(), goal: z.string().trim().max(3800).optional(),
  feedback: z.string().trim().max(2000).optional(), planner: z.string().optional(), builder: z.string().optional(),
  settings: settingsSchema.optional(), requestId: z.string().uuid().optional()
});

/** One controller per DSH session. Run data is under the plugin home, never read as config from the target repo. */
export class DesktopSession {
  private readonly directory: string;
  private readonly statePath: string;
  private readonly preferences: string;
  private current: RecordState | null;
  private busy = false;
  private get node() {
    if (process.env.AGENTFLOW_NODE) return process.env.AGENTFLOW_NODE;
    if (!process.versions['electron']) return process.execPath;
    return execFileSync('where.exe', ['node.exe'], { encoding:'utf8', windowsHide:true }).trim().split(/\r?\n/)[0]!;
  }

  constructor(home: string, readonly workspace: string, sessionId: string,
    private readonly catalog: () => Promise<CatalogGroup[]>,
    private readonly provider?: BootstrapDeps['generateOverride']) {
    this.directory = join(home, digest(realpathSync(workspace) + '\0' + sessionId).slice(0, 20));
    this.preferences = join(home, 'settings.json');
    this.statePath = join(this.directory, 'current.json');
    this.current = read<RecordState | null>(this.statePath, null);
    if (this.current && ['planning','starting'].includes(this.current.phase)) {
      this.current.phase = 'error';
      this.current.error = '上次操作中断，请核对后重新生成计划。';
    }
  }

  private settings(): Settings {
    return read<Settings>(this.preferences, { entry: detectEntry(), connections: [], billingAttestation: '', acceptSharedPrincipalRisk: false });
  }
  private async options() {
    const settings = this.settings();
    const groups = [...await this.catalog().catch(() => [])];
    // A fresh DSH profile can have no registered routes until sign-in. Keep
    // the two default DSH candidates selectable for an independent API key.
    if (!groups.length) groups.push({ id:'deepseek-official', name:'DeepSeek · 默认候选', models:[
      {id:'deepseek-v4-pro', name:'DeepSeek-V4-Pro'}, {id:'deepseek-flash', name:'DeepSeek-V4.1-Flash'}
    ] });
    const entries = new Map<string, ModelSpec>();
    for (const group of groups) for (const model of group.models) {
      const official = ['deepseek-official', 'deepseek'].includes(group.id);
      const item = ModelSpecSchema.parse({
        providerId: group.id, model: model.id, displayName: model.name || model.id,
        baseUrl: official ? 'https://api.deepseek.com' : 'UNCONFIGURED',
        credentialEnv: official ? 'DEEPSEEK_API_KEY' : 'PROVIDER_API_KEY'
      });
      entries.set(modelKey(item), item);
    }
    for (const spec of settings.connections) entries.set(modelKey(spec), spec);
    const models = [...entries.values()].map(spec => ({
      ...spec, key: modelKey(spec), group: groups.find(g => g.id === spec.providerId)?.name ?? spec.providerId,
      available: spec.baseUrl !== 'UNCONFIGURED' && Boolean(process.env[spec.credentialEnv])
    }));
    return { settings, models, workspace: this.workspace, entryReady: this.entryReady(settings.entry) };
  }
  private entryReady(file: string) {
    if (!isAbsolute(file) || basename(file) !== 'bin.js' || file.includes('app.asar') || !existsSync(file)) return false;
    const pkg = join(dirname(file), '..', 'package.json');
    return read(pkg, { name: '' }).name === '@deepseek-ai/dsh';
  }
  private persist(state: RecordState | null) {
    if (state) state.updated = new Date().toISOString();
    this.current = state;
    write(this.statePath, state);
  }
  private paths(state: Pick<RecordState, 'id'>) {
    const dataRoot = join(this.directory, state.id);
    const repo = join(dataRoot, 'source');
    return { dataRoot, repo, config: join(dataRoot, 'config.json'), hashes: join(dataRoot, 'baseline.json'),
      ...pathsFor({ dataRoot } as AgentFlowConfig) };
  }
  private async plan(s: RecordState, earlier?: RecordState) {
    const paths = this.paths(s);
    const { context, hashes } = snapshot(s.originId ? this.paths({id:s.originId}).integrationRoot : this.workspace, paths.repo);
    if (earlier?.draft) {
      const previous = compileGoal(earlier.goal, earlier.draft, earlier.id);
      s.inherited = [...new Set([...(earlier.inherited || []), ...previous.writablePaths, ...previous.checks.map(c => c.testPath)])];
    }
    write(paths.hashes, s.originId ? read(this.paths({id:s.originId}).hashes, {}) : hashes);
    s.progress = '正在拆解步骤并设计验收测试';
    this.persist(s);
    const db = openDatabase(paths.dbPath);
    try {
      migrate(db, acceptanceMigrations);
      const { generate } = planningSession(db, { projectName: basename(this.workspace), repositoryPath: paths.repo, models: s.models },
        { ...paths, ...(this.provider ? { generateOverride: this.provider } : {}) });
      const prompt = goalPrompt(s.goal, context, s.previous, s.history?.join('\n'));
      const answer = await generate(prompt);
      const result = parseAnswer(answer.text);
      if ('question' in result) { s.phase = 'question'; s.question = result.question; }
      else {
        compileGoal(s.goal, result, s.id);
        s.phase = 'draft'; s.draft = result;
      }
      this.persist(s);
    } finally { db.close(); }
  }
  private async approve(s: RecordState) {
    const settings = this.settings();
    if (!s.draft || !this.entryReady(settings.entry)) throw Error('请在设置中指定独立 DSH CLI 的 lib/bin.js');
    if (!settings.acceptSharedPrincipalRisk || !settings.billingAttestation.trim()) throw Error('请先在运行设置中确认本机权限和账户限额。');
    const paths = this.paths(s);
    const { checks, proposal, writablePaths } = compileGoal(s.goal, s.draft, s.id);
    const conf = AgentFlowConfigSchema.parse({
      ...configSkeleton({ projectName: basename(this.workspace), repositoryPath: paths.repo }),
      dataRoot: paths.dataRoot, goal: s.goal, requirements: proposal.requirements, writablePaths,
      sourcePaths: checks.map(c => c.testPath), checks: checks.map(({ content: _unused, ...c }) => c),
      milestoneTitles: ['基础能力', '功能交付'], models: s.models,
      acceptSharedPrincipalRisk: true, billingAttestation: settings.billingAttestation,
      dsh: { executable: this.node, entry: settings.entry, dshHome: join(paths.dataRoot, 'dsh') }
    });
    s.phase = 'starting'; this.persist(s);
    mkdirSync(conf.dsh.dshHome, { recursive: true });
    mkdirSync(paths.workspaceRoot, { recursive: true });
    baseline(paths.repo, checks);
    write(paths.config, conf);
    const db = openDatabase(paths.dbPath);
    try {
      const result = await bootstrapProject(db, {
        projectName: conf.projectName, repositoryPath: conf.repositoryPath, goal: conf.goal, requirements: conf.requirements,
        writablePaths, sourcePaths: conf.sourcePaths, checks: conf.checks, milestoneTitles: conf.milestoneTitles, models: conf.models,
        policy: { minTasks: 2, maxTasks: 12 }, maxRevisions: 0
      }, { ...paths, generateOverride: async () => ({ text: JSON.stringify(proposal), provider: conf.models.planner.providerId,
        model: conf.models.planner.model, usage: null, usageSource: 'UNAVAILABLE' }) });
      write(paths.statePath, toAgentFlowState(result, new Date().toISOString()));
    } finally { db.close(); }
    this.control(s, 'approve');
    this.launch(s);
  }
  private control(s: RecordState, action: string) {
    const paths = this.paths(s);
    execFileSync(this.node, [cli, action, '--config', paths.config], {
      cwd: paths.dataRoot, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000
    });
  }
  private launch(s: RecordState) {
    const paths = this.paths(s);
    const fd = openSync(join(paths.dataRoot, 'host.log'), 'a', 0o600);
    try {
      const child = spawn(this.node, [cli, 'run', '--config', paths.config], {
        detached: true, windowsHide: true, cwd: paths.dataRoot, stdio: ['ignore', fd, fd],
        env: { ...process.env, AGENTFLOW_MODEL_CREDENTIAL_NAMES: [s.models.planner.credentialEnv, s.models.builder.credentialEnv].join(',') }
      });
      child.on('error', e => { s.error = message(e); if (s === this.current) this.persist(s); });
      if (!child.pid) throw Error('无法启动 Node 24，请检查运行环境');
      s.pid = child.pid; s.phase = 'active'; delete s.error;
      this.persist(s);
      child.unref();
    } finally { closeSync(fd); }
  }
  private runtime(s: RecordState) {
    const paths = this.paths(s);
    const status = read<HostStatus>(paths.statusPath, {});
    const db = openDatabase(paths.dbPath);
    try {
      const tasks = new Map((db.prepare('SELECT data FROM tasks').all() as { data: string }[]).map(row => {
        const task = JSON.parse(row.data);
        return [task.spec.key, { status: task.status as string, accepted: !!task.acceptanceId && task.status === 'COMPLETED', reason: task.reason as string | null }];
      }));
      const actions = (db.prepare("SELECT result FROM command_receipts WHERE key LIKE 'auto/human-action/%' AND key NOT LIKE '%/resolution' AND key || '/resolution' NOT IN (SELECT key FROM command_receipts)").all() as { result: string }[]).map(row => JSON.parse(row.result));
      // A reservation and its settlement refer to the same usage. Only sum the latter.
      const usage = db.prepare(`SELECT json_extract(data,'$.roleId') AS role,
        SUM(json_extract(data,'$.inputTokens')) AS input, SUM(json_extract(data,'$.outputTokens')) AS output
        FROM budget_ledger_entries WHERE json_extract(data,'$.kind')='SETTLE' GROUP BY role`).all();
      const records = db.prepare(`SELECT e.id, t.task_key AS step, json_extract(e.data,'$.createdAt') AS at,
        json_extract(e.data,'$.evidenceType') AS kind, json_extract(e.data,'$.contentHash') AS hash
        FROM evidence_records e JOIN tasks t ON t.id=e.task_id
        WHERE json_extract(e.data,'$.verificationStatus')='VERIFIED'
          AND kind IN ('TEST_REPORT','REPAIR_DIRECTIVE','FILE_ARTIFACT','ROLE_RESULT_SET','PLAN_REUSE_DIRECTIVE')
        ORDER BY e.rowid DESC LIMIT 50`).all() as {id:string; step:string; at:string; kind:string; hash:string}[];
      const evidence = new LocalEvidenceFiles(paths.evidenceRoot);
      const activity = records.map(({id,step,at,kind,hash}) => {
        const event = { step:Number(step.split('-')[1]), at, kind };
        if (kind !== 'TEST_REPORT') return event;
        try {
          const bytes = evidence.read(id);
          if (evidence.hash(bytes) !== hash) return event;
          const report = JSON.parse(Buffer.from(bytes).toString('utf8'));
          return { ...event, passed:typeof report.passed === 'boolean' ? report.passed : undefined, detail:String(report.detail || '').slice(0,1200) };
        } catch { return event; }
      });
      const acceptance = assessAcceptanceFreshness({ state: status.state ?? null, integration: status.integration ?? null });
      const running = alive(s.pid);
      const ready = acceptance.currentState === 'READY_FOR_HUMAN_ACCEPTANCE';
      const state = ready ? 'ready' : running && status.pid !== s.pid ? 'starting' :
        !running ? 'interrupted' : status.state === 'PAUSED' ? 'paused' :
        status.state === 'DRAINING' ? 'pausing' : status.state === 'STOPPING' ? 'stopping' :
        status.state === 'BLOCKED_HUMAN_ACTION' || actions.length ? 'blocked' : status.state === 'WAITING_FOR_WINDOW' ? 'waiting' : 'running';
      return { state, running, activity, steps: s.draft!.steps.map((_, i) => tasks.get('step-' + (i + 1))),
        usage, actions, repairs: status.runStatus?.repairsIssued, updated: status.updatedAt, next: status.nextWindowAt,
        currentStep: status.runStatus?.currentStep,
        unknown: status.operations?.unknown || 0, location: paths.integrationRoot,
        reason: s.error || (acceptance.freshness !== 'NOT_APPLICABLE' && acceptance.reasons.join(' ')) ||
          status.error || status.runStatus?.lastError || status.reason || '' };
    } finally { db.close(); }
  }

  private repair(s: RecordState, requestId: string) {
    const paths = this.paths(s);
    const db = openDatabase(paths.dbPath);
    try {
      const { kernel, evidence, core } = planningSession(db, {
        projectName: basename(this.workspace), repositoryPath: paths.repo, models: s.models
      }, paths);
      const actions = new HumanActionService({ kernel, evidence });
      const req = actions.get(requestId);
      if (!req?.taskId || !req.options.some(o => o.option === 'AUTHORIZE_REPAIR')) throw Error('当前步骤无法直接重试');
      const task = core.tasks(req.planVersionId).find(t => t.id === req.taskId);
      if (!task?.quiescent || !['BLOCKED','FAILED'].includes(task.status)) throw Error('等待上次执行结束后才能继续。');
      if (!actions.resolutionOf(requestId))
        actions.resolve(requestId, { decision: 'AUTHORIZE_REPAIR', actor: currentOperatorIdentity().account, note: 'AgentFlow 桌面确认追加一次修复' }, requestId);
      core.transition(task.id, task.rowVersion, 'READY', 'Operator authorized repair', { blockResolved: true, retryAuthorized: true }, 'desktop-repair/' + requestId);
    } finally { db.close(); }
  }

  private view() {
    const s = this.current;
    return s && { ...s, ...(s.phase === 'active' || s.phase === 'applied' ? { run: this.runtime(s) } : {}) };
  }
  async request(raw: unknown) {
    const q = command.parse(raw);
    if (q.action === 'status') return { session: this.view() };
    if (q.action === 'load') return { ...await this.options(), session: this.view() };
    if (this.busy) throw Error('操作处理中，请稍候');
    this.busy = true;
    try {
      const s = this.current;
      if (q.action === 'settings' && q.settings) {
        write(this.preferences, q.settings);
        return { ...await this.options(), session: this.view() };
      }
      if (q.id !== s?.id) throw Error('任务已更新，请刷新后重试');
      const run = s?.phase === 'active' ? this.runtime(s) : null;
      if (q.action === 'reset' && !run?.running && !run?.unknown) this.persist(null);
      else if (q.action === 'plan' && q.goal && !run?.running && !run?.unknown) {
        const { models } = await this.options();
        function select(key?: string) {
          const item = models.find(i => i.key === key && i.available);
          if (!item) throw Error('模型尚未连接，请检查提供商与密钥环境变量。');
          const { key: _key, group: _group, available: _available, ...spec } = item;
          return ModelSpecSchema.parse(spec);
        }
        const builder = select(q.builder);
        // The ACP overlay registers its own metered route. It cannot shadow
        // a built-in DSH route such as deepseek-official.
        builder.providerId = 'agentflow-' + digest(modelKey(builder)).slice(0,12);
        const next: RecordState = { id: randomUUID(), goal: q.goal,
          models: { planner: select(q.planner), builder }, phase: 'planning', updated: '',
          progress: '分析当前项目', ...(s?.draft ? { previous: s.draft } : {}),
          history: [...(s?.history ?? []), ...(s?.question ? [s.question] : []), ...(q.feedback ? [q.feedback] : [])] };
        if (s && run?.state === 'ready') next.originId = s.id;
        else if (s?.originId) { next.originId = s.originId; next.inherited = s.inherited ?? []; }
        this.persist(next);
        try { await this.plan(next, s && run?.state === 'ready' ? s : undefined); }
        catch (e) { next.phase = 'error'; next.error = message(e); this.persist(next); }
      } else if (q.action === 'approve' && s?.phase === 'draft') {
        try { await this.approve(s); }
        catch (e) {
          if (this.current?.phase !== 'starting') throw e;
          s.phase = 'error'; s.error = message(e); this.persist(s);
        }
      } else if (s && run) {
        const paths = this.paths(s);
        if (q.action === 'pause' && run.running) this.control(s, 'pause');
        else if (q.action === 'stop' && run.running) this.control(s, 'stop');
        else if (q.action === 'resume' && !run.unknown && run.state !== 'ready') {
          this.control(s, 'resume');
          if (!run.running) this.launch(s);
        } else if (q.action === 'repair' && q.requestId && !run.unknown) {
          this.repair(s, q.requestId);
          this.control(s, 'resume');
          if (!run.running) this.launch(s);
        } else if (q.action === 'diff' || q.action === 'apply') {
          const checks = compileGoal(s.goal, s.draft!, s.id).checks;
          const outputs = s.draft!.steps.flatMap(step => step.files);
          if (q.action === 'diff') {
            const base = read(paths.statePath, { baseCommit: '' }).baseCommit;
            return { diff: git(paths.integrationRoot, 'diff', '--no-ext-diff', base, 'HEAD', '--', ...outputs).slice(0, 120000) };
          }
          if (run.state !== 'ready') throw Error('请等待集成和验收检查通过');
          applyDelivery(this.workspace, paths.integrationRoot, [...new Set([...(s.inherited || []), ...outputs, ...checks.map(c => c.testPath)])], read(paths.hashes, {}));
          s.phase = 'applied'; this.persist(s);
        } else throw Error('此操作不适用于当前任务');
      } else throw Error('请等待当前任务结束');
      return { session: this.view() };
    } finally { this.busy = false; }
  }
}
