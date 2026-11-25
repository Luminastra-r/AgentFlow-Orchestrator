// Independent wire peer. It imports no AgentFlow Adapter or Core services.
// Only standard ACP methods/notifications are exchanged on stdout.
import { createInterface } from 'node:readline';
import { randomUUID, createHash } from 'node:crypto';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
type Scenario = {
    mode?: string;
    delayMs?: number;
    stateFile?: string;
    noClose?: boolean;
    noResume?: boolean;
    badVersion?: boolean;
    noModel?: boolean;
    roleContext?: boolean;
};
const config = JSON.parse(process.argv[2] ?? '{}') as Scenario;
const sessions = new Map<string, {
    cwd: string;
    model: string;
}>();
const attached = new Set<string>();
if (config.stateFile && existsSync(config.stateFile))
    for (const [id, s] of Object.entries(JSON.parse(readFileSync(config.stateFile, 'utf8')) as Record<string, {
        cwd: string;
        model: string;
    }>))
        sessions.set(id, s);
const persist = () => {
    if (config.stateFile)
        writeFileSync(config.stateFile, JSON.stringify(Object.fromEntries(sessions)));
};
const active = new Map<string, {
    id: string | number;
    timer: ReturnType<typeof setTimeout>;
}>();
let permissionDenied = false, fileRequestDenied = false, orderingPermission = 'none';
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');
const answer = (id: string | number, result: unknown) => send({ jsonrpc: '2.0', id, result });
const fail = (id: string | number) => send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Rejected by independent Fake ACP peer' } });
const options = (s: {
    model: string;
}) => config.noModel ? [] : [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: s.model, options: [{ group: 'fake', name: 'Fake catalog', options: [{ value: 'fake/model', name: 'Fake model' }] }] }];
const update = (sessionId: string, update: unknown) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
async function handle(m: {
    jsonrpc: string;
    id?: string | number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
}) {
    const p = m.params ?? {}, sid = String(p.sessionId ?? ''), id = m.id;
    if (!m.method && id === 'permission-probe') {
        permissionDenied = JSON.stringify(m.result) === '{"outcome":{"outcome":"cancelled"}}';
        return;
    }
    if (!m.method && id === 'file-probe') {
        fileRequestDenied = typeof m.error === 'object' && m.error !== null && 'code' in m.error && m.error.code === -32601;
        return;
    }
    if (!m.method && id === 'ordering-probe') {
        orderingPermission = JSON.stringify(m.result);
        return;
    }
    if (m.method === 'initialize' && id !== undefined) {
        if (config.mode === 'init-fail') {
            fail(id);
            return;
        }
        answer(id, { protocolVersion: config.badVersion ? 2 : 1, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' }, agentCapabilities: { ...(config.roleContext ? {experimental: {'agentflow/fake-context-v1': true}} : {}), sessionCapabilities: { ...(!config.noClose ? { close: {} } : {}), ...(!config.noResume ? { resume: {} } : {}), list: {} } }, authMethods: [] });
        return;
    }
    if (m.method === 'session/new' && id !== undefined) {
        const s = { cwd: String(p.cwd), model: 'fake/model' }, sid = randomUUID();
        sessions.set(sid, s);
        attached.add(sid);
        persist();
        answer(id, { sessionId: sid, configOptions: options(s) });
        return;
    }
    if (m.method === 'session/resume' && id !== undefined) {
        const s = sessions.get(sid);
        if (!s || s.cwd !== p.cwd || config.noResume || attached.has(sid)) {
            fail(id);
            return;
        }
        attached.add(sid);
        answer(id, { configOptions: options(s) });
        return;
    }
    if (m.method === 'session/set_config_option' && id !== undefined) {
        const s = sessions.get(sid);
        if (!s || p.configId !== 'model' || p.value !== 'fake/model') {
            fail(id);
            return;
        }
        s.model = String(p.value);
        persist();
        answer(id, { configOptions: options(s) });
        return;
    }
    if (m.method === 'session/list' && id !== undefined) {
        answer(id, { sessions: [...sessions].map(([sessionId, s]) => ({ sessionId, cwd: s.cwd })) });
        return;
    }
    if (m.method === 'session/close' && id !== undefined) {
        if (config.mode === 'close-timeout')
            return;
        if (config.noClose || !attached.has(sid)) {
            fail(id);
            return;
        }
        const a = active.get(sid);
        if (a) {
            clearTimeout(a.timer);
            active.delete(sid);
            answer(a.id, { stopReason: 'cancelled' });
        }
        attached.delete(sid);
        persist();
        answer(id, {});
        return;
    }
    if (m.method === 'session/cancel') {
        const a = active.get(sid);
        if (config.mode === 'cancel-timeout' || config.mode === 'cancel-unsupported')
            return;
        if (a) {
            const cancel = () => { clearTimeout(a.timer); active.delete(sid); answer(a.id, { stopReason: 'cancelled' }); };
            if (config.mode === 'cancel-late')
                setTimeout(cancel, 150);
            else
                cancel();
        }
        return;
    }
    if (m.method === 'session/prompt' && id !== undefined) {
        if (config.roleContext) {
            try {
                const text = (p.prompt as {text:string}[])[0]!.text;
                const envelope = JSON.parse(text);
                if (envelope.protocol !== 'agentflow-fake-context-v1' || !envelope.role_instructions || !envelope.task_constraints || !Array.isArray(envelope.data_only) || !envelope.context_package_id || !envelope.context_hash) throw Error('Invalid role context');
                writeFileSync(join(sessions.get(sid)!.cwd, 'received-context.json'), JSON.stringify(envelope));
            } catch { fail(id); return; }
        }
        const s = sessions.get(sid);
        if (!s || !attached.has(sid) || active.has(sid)) {
            fail(id);
            return;
        }
        if (config.mode === 'oversized') {
            process.stdout.write('x'.repeat(2 * 1048576) + '\n');
            return;
        }
        if (config.mode === 'disconnect') {
            process.exit(51);
        }
        if (config.mode === 'failure') {
            fail(id);
            return;
        }
        if (config.mode === 'bad-error') {
            send({ jsonrpc: '2.0', id, error: null });
            return;
        }
        if (config.mode === 'permission') {
            send({ jsonrpc: '2.0', id: 'permission-probe', method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'permission-tool', title: 'Access denied scope', status: 'pending' }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }] } });
            send({ jsonrpc: '2.0', id: 'file-probe', method: 'fs/read_text_file', params: { sessionId: sid, path: join(s.cwd, '..', 'outside.json') } });
        }
        if (config.mode === 'permission-before-tool') {
            send({ jsonrpc: '2.0', id: 'ordering-probe', method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'ordering-tool' }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] } });
            setTimeout(() => update(sid, { sessionUpdate: 'tool_call', toolCallId: 'ordering-tool', title: 'read', kind: 'read', status: 'in_progress', rawInput: { path: 'src/math.ts' } }), 50);
        }
        if (config.mode === 'permission-after-tool') {
            update(sid, { sessionUpdate: 'tool_call', toolCallId: 'ordering-tool', title: 'read', kind: 'read', status: 'in_progress', rawInput: { path: 'src/math.ts' } });
            send({ jsonrpc: '2.0', id: 'ordering-probe', method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'ordering-tool' }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] } });
        }
        if (config.mode === 'invalid-payload')
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 42 } } });
        if (config.mode === 'out-of-order')
            update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [] });
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'process files', kind: 'other', status: 'in_progress', rawInput: { apiKey: 'secret-provider-key', authorization: 'Bearer hidden-value' } });
        const done = { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [] };
        update(sid, done);
        if (config.mode === 'duplicate')
            update(sid, done);
        update(sid, { sessionUpdate: 'usage_update', used: 120, size: 8192 });
        if (config.mode === 'response-lost' || config.mode === 'submission-timeout') {
            active.set(sid, { id, timer: setTimeout(() => { }, 60000) });
            return;
        }
        const timer = setTimeout(() => {
            active.delete(sid);
            if (config.mode !== 'no-evidence') {
                const text = String((p.prompt as {
                    text: string;
                }[] | undefined)?.[0]?.text ?? '{}');
                let inputId = 'file-0', inputHash = 'a'.repeat(64);
                try {
                    const body = JSON.parse(text) as {
                        inputId?: string;
                        inputHash?: string;
                        data_only?: {source_type:string;content:{spec?:{executionContract?:{inputManifest?:{id:string;contentHash:string}[]}}}}[];
                    };
                    inputId = body.inputId ?? inputId;
                    inputHash = body.inputHash ?? inputHash;
                    const manifest=body.data_only?.find(c=>c.source_type==='TASK')?.content.spec?.executionContract?.inputManifest?.[0];
                    if(manifest){inputId=manifest.id;inputHash=manifest.contentHash;}
                }
                catch { }
                const file = join(s.cwd, 'output.json'), bytes = Buffer.from(JSON.stringify({ inputId, inputHash, output: 'processed by Fake ACP peer, no LLM' }));
                writeFileSync(file, bytes);
                const uri = config.mode === 'outside-artifact' ? pathToFileURL(join(s.cwd, '..', 'outside.json')).href : pathToFileURL(file).href;
                const hash = config.mode === 'bad-hash' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex');
                update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'message-1', content: { type: 'text', text: JSON.stringify({ agentflowArtifacts: [{ uri, sha256: hash }], ...(config.mode === 'large-result' ? { padding: 'x'.repeat(6000) } : {}), ...(config.mode === 'permission' ? { clientPermission: permissionDenied ? 'cancelled' : 'unsafe', clientFileRead: fileRequestDenied ? 'rejected' : 'unsafe' } : {}), ...(config.mode === 'permission-before-tool' || config.mode === 'permission-after-tool' ? { orderingPermission } : {}) }) } });
            }
            else
                update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'message-1', content: { type: 'text', text: '全部完成。' } });
            answer(id, { stopReason: config.mode === 'bad-terminal' ? 'invalid_stop_reason' : 'end_turn' });
            if (config.mode === 'duplicate')
                answer(id, { stopReason: 'end_turn' });
        }, config.delayMs ?? 20);
        active.set(sid, { id, timer });
        return;
    }
    if (m.method && id !== undefined)
        fail(id);
}
createInterface({ input: process.stdin }).on('line', line => {
    try {
        void handle(JSON.parse(line) as Parameters<typeof handle>[0]).catch(() => { process.exitCode = 52; });
    }
    catch {
        process.exitCode = 53;
    }
});
process.stdin.on('end', () => {
    for (const a of active.values())
        clearTimeout(a.timer);
    process.exit();
});
