import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AdapterError, type JsonRpcPeer } from '../../../ports/agent-adapter.js';
import { ensure } from '../../../domain/errors.js';
import { z } from 'zod';
export interface PeerCloseInfo { code: number | null; signal: string | null; reason: 'EXIT' | 'ERROR' | 'STREAM' | 'CLOSED' }
/** A pre-established byte channel. Used when the ACP peer runs under a different
 * OS principal and Host handles cannot be inherited across logon sessions. */
export interface PeerIo {
    readonly pid?: number;
    write(chunk: string): void;
    onData(listener: (chunk: Buffer) => void): void;
    onClose(listener: (info: PeerCloseInfo) => void): void;
    kill(): void;
}
export class StdioJsonRpcPeer implements JsonRpcPeer {
    private readonly io: PeerIo;
    private readonly pending = new Map<string, {
        resolve: (v: unknown) => void;
        reject: (e: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    private readonly notifications = new Set<(method: string, params: unknown) => void>();
    private readonly responses = new Set<(id: string, result: unknown, error: boolean) => void>();
    private readonly disconnects = new Set<(info?: {code:number|null;signal:string|null;reason:'EXIT'|'ERROR'|'STREAM'|'CLOSED'}) => void>();
    private readonly clientRequests = new Set<(method: string, params: unknown) => Promise<unknown> | unknown>();
    private buffer = '';
    private decoder = new TextDecoder('utf-8', { fatal: true });
    private closed = false;
    private exit: {code:number|null;signal:string|null;reason:'EXIT'|'ERROR'|'STREAM'|'CLOSED'} = { code: null, signal: null, reason: 'STREAM' };
    constructor(config: {
        executable: string;
        args: readonly string[];
        cwd: string;
        env?: Readonly<Record<string,string>>;
        maxFrameBytes?: number;
        maxConcurrent?: number;
        onSpawn?:(receipt:{pid:number;parent_pid:number;executable_path:string;evidence_level:'CONFIG_DECLARED'})=>void;
        /** Pre-established channel. When present no process is spawned and the
         * declared executable/args stay metadata for the record only. */
        transport?: PeerIo;
    }) {
        ensure(isAbsolute(config.executable) && isAbsolute(config.cwd), 'UNSAFE_PROCESS', 'Executable and cwd must be absolute');
        ensure(!/\.(cmd|bat|ps1)$/i.test(config.executable), 'UNSAFE_PROCESS', 'Shell launchers are not accepted');
        for (const a of [config.executable, ...config.args])
            ensure(!/[\0\r\n;&|<>`]/.test(a), 'UNSAFE_PROCESS', 'Unsafe process parameter');
        this.maxBytes = config.maxFrameBytes ?? 1048576;
        this.maxConcurrent = config.maxConcurrent ?? 32;
        ensure(Number.isSafeInteger(this.maxBytes) && this.maxBytes >= 256 && this.maxBytes <= 8 * 1048576, 'INVALID_SIZE_LIMIT', 'Invalid frame bound');
        ensure(Number.isInteger(this.maxConcurrent) && this.maxConcurrent > 0 && this.maxConcurrent <= 128, 'INVALID_CONCURRENCY', 'Invalid request bound');
        if (config.transport) {
            this.io = config.transport;
            if (config.transport.pid) config.onSpawn?.({ pid: config.transport.pid, parent_pid: process.pid, executable_path: config.executable, evidence_level: 'CONFIG_DECLARED' });
        }
        else {
            const env: NodeJS.ProcessEnv = {};
            // The child never inherits credentials, user profile state or unrelated
            // host variables by default. A host may add explicit values.
            for (const key of ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'COMSPEC', 'PATHEXT'])
                if (process.env[key])
                    env[key] = process.env[key];
            if (config.env) {
                const entries = Object.entries(config.env);
                ensure(entries.length <= 32, 'UNSAFE_PROCESS', 'Too many environment overrides');
                for (const [key, value] of entries) {
                    ensure(/^[A-Z_][A-Z0-9_]{0,63}$/.test(key), 'UNSAFE_PROCESS', 'Unsafe environment name');
                    ensure(typeof value === 'string' && value.length <= 4096 && !/[\0\r\n]/.test(value), 'UNSAFE_PROCESS', 'Unsafe environment value');
                    env[key] = value;
                }
            }
            const child = spawn(config.executable, [...config.args], { cwd: config.cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
            if(child.pid)config.onSpawn?.({pid:child.pid,parent_pid:process.pid,executable_path:config.executable,evidence_level:'CONFIG_DECLARED'});
            this.io = {
                ...(child.pid ? { pid: child.pid } : {}),
                write: (chunk: string) => { child.stdin.write(chunk); },
                onData: (listener) => { child.stdout.on('data', listener); },
                onClose: (listener) => {
                    child.on('error', () => listener({ code: null, signal: null, reason: 'ERROR' }));
                    child.on('exit', (code, signal) => listener({ code, signal, reason: 'EXIT' }));
                    child.stdin.on('error', () => listener({ code: null, signal: null, reason: 'STREAM' }));
                },
                kill: () => { child.kill(); },
            };
        }
        this.io.onData((chunk: Buffer) => {
            try {
                this.buffer += this.decoder.decode(chunk, { stream: true });
                let pos;
                while ((pos = this.buffer.indexOf('\n')) >= 0) {
                    const line = this.buffer.slice(0, pos);
                    this.buffer = this.buffer.slice(pos + 1);
                    if (line.trim())
                        this.receive(line);
                }
                if (Buffer.byteLength(this.buffer) > this.maxBytes)
                    this.fail();
            }
            catch {
                this.fail();
            }
        });
        // Never forward untrusted stderr, credentials or arbitrary process errors.
        this.io.onClose(info => { this.exit = { code: info.code, signal: info.signal, reason: info.reason === 'EXIT' ? 'EXIT' : info.reason }; this.fail(); });
    }
    private readonly maxBytes: number;
    private readonly maxConcurrent: number;
    private receive(line: string) {
        if (Buffer.byteLength(line) > this.maxBytes)
            throw new AdapterError('PROTOCOL_ERROR', 'Frame exceeds bound');
        const m = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.json().optional(), result: z.json().optional(), error: z.object({ code: z.number().int(), message: z.string(), data: z.json().optional() }).optional() }).parse(JSON.parse(line) as unknown);
        if (m.method) {
            if (m.id !== undefined) {
                void this.answerClientRequest(m.id, m.method, m.params ?? {});
                return;
            }
            for (const listener of this.notifications)
                listener(m.method, m.params ?? {});
            return;
        }
        if (m.id === undefined || (m.result === undefined) === (m.error === undefined))
            throw new AdapterError('PROTOCOL_ERROR', 'Invalid response envelope');
        const id = String(m.id);
        for (const listener of this.responses)
            listener(id, m.error ?? m.result, m.error !== undefined);
        const pending = this.pending.get(id);
        if (!pending)
            return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        if (m.error !== undefined)
            pending.reject(new AdapterError('REJECTED', 'ACP peer rejected request'));
        else
            pending.resolve(m.result);
    }
    private answerClientRequest(id: string | number, method: string, params: unknown) {
        // Only the one negotiation-defined permission method reaches a policy.
        // Every other unadvertised client capability stays a protocol-level error.
        if (method !== 'session/request_permission') {
            try {
                this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Client capability not authorized' } });
            }
            catch {
                this.fail();
            }
            return;
        }
        const handler = [...this.clientRequests].at(-1);
        if (!handler) {
            try {
                this.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
            }
            catch {
                this.fail();
            }
            return;
        }
        Promise.resolve().then(() => handler(method, params)).then(result => {
            this.write({ jsonrpc: '2.0', id, result });
        }).catch(() => {
            try {
                this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Client request handler failed' } });
            }
            catch {
                this.fail();
            }
        });
    }
    private write(value: unknown) {
        if (this.closed)
            throw new AdapterError('UNKNOWN', 'Connection is closed');
        const line = JSON.stringify(value) + '\n';
        if (Buffer.byteLength(line) > this.maxBytes)
            throw new AdapterError('REJECTED', 'Outbound frame exceeds bound');
        this.io.write(line);
    }
    request(method: string, params: unknown, timeoutMs: number, requestId = randomUUID()): Promise<unknown> {
        if (this.closed)
            return Promise.reject(new AdapterError('UNKNOWN', 'Connection is closed'));
        if (this.pending.size >= this.maxConcurrent || this.pending.has(requestId))
            return Promise.reject(new AdapterError('REJECTED', 'Request concurrency or identity conflict'));
        if (!Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 3600000)
            return Promise.reject(new AdapterError('REJECTED', 'Invalid request timeout'));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(requestId); reject(new AdapterError('UNKNOWN', 'ACP response deadline elapsed; request may have executed')); }, timeoutMs);
            this.pending.set(requestId, { resolve, reject, timer });
            try {
                this.write({ jsonrpc: '2.0', id: requestId, method, params });
            }
            catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(error);
            }
        });
    }
    notify(method: string, params: unknown) { this.write({ jsonrpc: '2.0', method, params }); }
    onNotification(listener: (method: string, params: unknown) => void) { this.notifications.add(listener); return () => { this.notifications.delete(listener); }; }
    onResponse(listener: (id: string, result: unknown, error: boolean) => void) { this.responses.add(listener); return () => { this.responses.delete(listener); }; }
    onDisconnect(listener: (info?: {code:number|null;signal:string|null;reason:'EXIT'|'ERROR'|'STREAM'|'CLOSED'}) => void) { this.disconnects.add(listener); return () => { this.disconnects.delete(listener); }; }
    onClientRequest(listener: (method: string, params: unknown) => Promise<unknown> | unknown) { this.clientRequests.add(listener); return () => { this.clientRequests.delete(listener); }; }
    /** Terminal transport fact; EXIT is a process observation, never a task outcome. */
    get exitInfo() { return { ...this.exit, closed: this.closed }; }
    private fail(reason: 'EXIT'|'ERROR'|'STREAM'|'CLOSED' = 'STREAM') {
        if (this.closed)
            return;
        this.closed = true;
        if (this.exit.reason !== 'EXIT' && reason !== 'STREAM')
            this.exit = { ...this.exit, reason };
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(new AdapterError('UNKNOWN', 'ACP connection interrupted'));
        }
        this.pending.clear();
        this.io.kill();
        for (const fn of this.disconnects)
            try {
                fn(this.exit);
            }
            catch { /* Persistence failure is observable as UNKNOWN; never accept missing facts. */ }
    }
    close() { if (!this.closed && this.exit.reason !== 'EXIT') this.exit = { ...this.exit, reason: 'CLOSED' }; this.fail('CLOSED'); }
}
