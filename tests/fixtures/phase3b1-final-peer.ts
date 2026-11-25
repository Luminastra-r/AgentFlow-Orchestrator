// Independent wire peer. It imports no AgentFlow Adapter or Core services.
// Only standard ACP methods/notifications are exchanged on stdout.
import { createInterface } from 'node:readline';
import { randomUUID, createHash } from 'node:crypto';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
type Scenario = {
    mode?: string;
    modesByTask?: Record<string, string>;
    artifactNameByTask?: Record<string, string>;
    delayMs?: number;
    stateFile?: string;
    noClose?: boolean;
    noResume?: boolean;
    badVersion?: boolean;
    noModel?: boolean;
    roleContext?: boolean;
    writeContextFile?: boolean;
    /** Number of initial prompts that end at max_tokens without writing output. */
    maxTokensPrompts?: number;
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
const promptCounts = new Map<string, number>();
let permissionDenied = false, fileRequestDenied = false;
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
                if (config.writeContextFile !== false) writeFileSync(join(sessions.get(sid)!.cwd, 'received-context.json'), JSON.stringify(envelope));
            } catch { fail(id); return; }
        }
        const s = sessions.get(sid);
        if (!s || !attached.has(sid) || active.has(sid)) {
            fail(id);
            return;
        }
        const promptText = String((p.prompt as { text: string }[] | undefined)?.[0]?.text ?? '{}');
        let promptTaskKey = 'unknown';
        try {
            const body = JSON.parse(promptText) as { data_only?: { source_type: string; content?: { spec?: { key?: string } } }[] };
            promptTaskKey = body.data_only?.find(c => c.source_type === 'TASK')?.content?.spec?.key ?? promptTaskKey;
        } catch { }
        const mode = (config.modesByTask ?? {})[promptTaskKey] ?? config.mode;
        if (mode === 'oversized') {
            process.stdout.write('x'.repeat(2 * 1048576) + '\n');
            return;
        }
        if (mode === 'disconnect') {
            process.exit(51);
        }
        if (mode === 'failure') {
            fail(id);
            return;
        }
        if (mode === 'bad-error') {
            send({ jsonrpc: '2.0', id, error: null });
            return;
        }
        if (mode === 'permission') {
            send({ jsonrpc: '2.0', id: 'permission-probe', method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'permission-tool', title: 'Access denied scope', status: 'pending' }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }] } });
            send({ jsonrpc: '2.0', id: 'file-probe', method: 'fs/read_text_file', params: { sessionId: sid, path: join(s.cwd, '..', 'outside.json') } });
        }
        if (mode === 'invalid-payload')
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 42 } } });
        if (mode === 'out-of-order')
            update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [] });
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'process files', kind: 'other', status: 'in_progress', rawInput: { apiKey: 'secret-provider-key', authorization: 'Bearer hidden-value' } });
        const done = { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [] };
        update(sid, done);
        if (mode === 'duplicate')
            update(sid, done);
        update(sid, { sessionUpdate: 'usage_update', used: 120, size: 8192 });
        const promptCount = (promptCounts.get(promptTaskKey) ?? 0) + 1;
        promptCounts.set(promptTaskKey, promptCount);
        if (config.maxTokensPrompts && promptCount <= config.maxTokensPrompts) {
            update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'message-partial', content: { type: 'text', text: 'Partial work only; the turn ended at the model output limit.' } });
            const timer = setTimeout(() => { active.delete(sid); answer(id, { stopReason: 'max_tokens' }); }, config.delayMs ?? 20);
            active.set(sid, { id, timer });
            return;
        }
        if (mode === 'response-lost' || mode === 'submission-timeout') {
            active.set(sid, { id, timer: setTimeout(() => { }, 60000) });
            return;
        }
        const timer = setTimeout(() => {
            active.delete(sid);
            if (mode !== 'no-evidence') {
                const text = String((p.prompt as {
                    text: string;
                }[] | undefined)?.[0]?.text ?? '{}');
                let inputId = 'file-0', inputHash = 'a'.repeat(64), taskKey = 'unknown';
                try {
                    const body = JSON.parse(text) as {
                        inputId?: string;
                        inputHash?: string;
                        data_only?: {source_type:string;content:{spec?:{executionContract?:{inputManifest?:{id:string;contentHash:string}[]}}}}[];
                    };
                    const task = body.data_only?.find(c => c.source_type === 'TASK')?.content as {spec?:{key?:string}} | undefined;
                    taskKey = task?.spec?.key ?? taskKey;
                    if (!/^[A-Za-z0-9_-]+$/.test(taskKey)) throw Error('Invalid task key');
                    inputId = body.inputId ?? inputId;
                    inputHash = body.inputHash ?? inputHash;
                    const manifest=body.data_only?.find(c=>c.source_type==='TASK')?.content.spec?.executionContract?.inputManifest?.[0];
                    if(manifest){inputId=manifest.id;inputHash=manifest.contentHash;}
                }
                catch { }
                const artifactName = (config.artifactNameByTask ?? {})[taskKey] ?? taskKey;
                const initial = !existsSync(join(s.cwd, artifactName + '.json'));
                const sources: Record<string,{name:string;source:string}> = {
                    files:{name:'model.cjs',source:"exports.add=(a,text)=>[...a,{text,done:false}];exports.complete=(a,i)=>a.map((x,n)=>n===i?{...x,done:true}:x);\n"},
                    files2:{name:'storage.cjs',source:initial?'const broken = ;\n':"const fs=require('fs');exports.load=p=>fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):[];exports.save=(p,a)=>fs.writeFileSync(p,JSON.stringify(a));\n"},
                    files3:{name:'cli.cjs',source:initial?"const m=require('./model.cjs'),s=require('./storage.cjs');const [p,c,v]=process.argv.slice(2);let a=s.load(p);if(c==='add'){a=m.add(a,v);s.save(p,a)}else if(c==='list')console.log(JSON.stringify(a));else process.exit(2);\n":"const m=require('./model.cjs'),s=require('./storage.cjs');const [p,c,v]=process.argv.slice(2);let a=s.load(p);if(c==='add'){a=m.add(a,v);s.save(p,a)}else if(c==='complete'){a=m.complete(a,Number(v));s.save(p,a)}else if(c==='list')console.log(JSON.stringify(a));else process.exit(2);\n"},
                    files4:{name:'test.cjs',source:"const assert=require('assert'),m=require('./model.cjs');assert.equal(m.complete(m.add([],'x'),0)[0].done,true);\n"},
                    files5:{name:'README.md',source:'Run node cli.cjs DATA add TEXT, list, or complete INDEX.\n'},
                };
                const part=sources[taskKey];if(!part)throw Error('Unknown task');
                const file = join(s.cwd, artifactName + '.json'), bytes = Buffer.from(JSON.stringify({ inputId, inputHash, taskKey, ...part, output: existsSync(file) ? 'repaired by Fake ACP peer, no LLM' : 'initial by Fake ACP peer, no LLM' }));
                writeFileSync(file, bytes);
                const uri = mode === 'outside-artifact' ? pathToFileURL(join(s.cwd, '..', 'outside.json')).href : pathToFileURL(file).href;
                const hash = mode === 'bad-hash' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex');
                update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'message-1', content: { type: 'text', text: JSON.stringify({ agentflowArtifacts: [{ uri, sha256: hash }], ...(mode === 'large-result' ? { padding: 'x'.repeat(6000) } : {}), ...(mode === 'permission' ? { clientPermission: permissionDenied ? 'cancelled' : 'unsafe', clientFileRead: fileRequestDenied ? 'rejected' : 'unsafe' } : {}) }) } });
            }
            else
                update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'message-1', content: { type: 'text', text: '全部完成。' } });
            answer(id, { stopReason: mode === 'bad-terminal' ? 'invalid_stop_reason' : 'end_turn' });
            if (mode === 'duplicate')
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

