import { constants, lstatSync, existsSync, mkdirSync, openSync, fstatSync, writeFileSync, fsyncSync, closeSync, readSync, realpathSync } from 'node:fs';
import { resolve, parse, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { Id } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { EvidenceFiles } from '../../ports/execution-store.js';
export class LocalEvidenceFiles implements EvidenceFiles {
    readonly root: string;
    constructor(root: string, readonly maxBytes = 8 * 1024 * 1024) {
        ensure(isAbsolute(root), 'INVALID_EVIDENCE_ROOT', 'Evidence root must be absolute');
        ensure(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 64 * 1024 * 1024, 'INVALID_SIZE_LIMIT', 'Invalid evidence limit');
        this.root = resolve(root);
        this.checkParents(this.root);
        mkdirSync(this.root, { recursive: true });
        this.checkParents(this.root);
        ensure(realpathSync(this.root).toLowerCase() === this.root.toLowerCase(), 'UNSAFE_PATH', 'Evidence root must be canonical');
    }
    private checkParents(path: string): void {
        const p = parse(path);
        let current = p.root;
        for (const part of path.slice(p.root.length).split(/[\\/]/).filter(Boolean)) {
            current = join(current, part);
            if (existsSync(current)) {
                const stat = lstatSync(current);
                ensure(!stat.isSymbolicLink(), 'UNSAFE_PATH', 'Evidence path contains a symbolic link or junction');
            }
        }
    }
    path(id: string): string {
        Id.parse(id);
        this.checkParents(this.root);
        const path = join(this.root, `${id}.blob`), rel = relative(this.root, path);
        ensure(!rel.startsWith('..') && !isAbsolute(rel), 'UNSAFE_PATH', 'Evidence path escaped root');
        if (existsSync(path))
            ensure(!lstatSync(path).isSymbolicLink(), 'UNSAFE_PATH', 'Evidence links are forbidden');
        return path;
    }
    hash(content: Uint8Array): string { return createHash('sha256').update(content).digest('hex'); }
    put(id: string, content: Uint8Array) {
        ensure(content.byteLength <= this.maxBytes, 'EVIDENCE_TOO_LARGE', 'Evidence exceeds configured size limit');
        const path = this.path(id), fd = openSync(path, 'wx', 0o600);
        try {
            writeFileSync(fd, content);
            fsyncSync(fd);
            ensure(fstatSync(fd).size === content.byteLength, 'EVIDENCE_WRITE_FAILED', 'Evidence size mismatch');
        }
        finally {
            closeSync(fd);
        }
        return { storageUri: `${id}.blob`, contentHash: this.hash(content), fileSize: content.byteLength };
    }
    read(id: string): Uint8Array {
        const path = this.path(id), before = lstatSync(path);
        ensure(before.isFile() && before.size <= this.maxBytes, 'UNSAFE_EVIDENCE', 'Not a bounded regular file');
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
            const opened = fstatSync(fd);
            ensure(opened.isFile() && opened.size === before.size && opened.ino === before.ino && opened.dev === before.dev, 'UNSAFE_PATH', 'Evidence changed during opening');
            const output = Buffer.alloc(opened.size);
            let read = 0;
            while (read < output.length) {
                const n = readSync(fd, output, read, output.length - read, read);
                ensure(n > 0, 'EVIDENCE_TRUNCATED', 'Evidence was truncated');
                read += n;
            }
            const after = fstatSync(fd);
            ensure(after.size === opened.size && after.mtimeMs === opened.mtimeMs, 'EVIDENCE_CHANGED', 'Evidence changed during read');
            return output;
        }
        finally {
            closeSync(fd);
        }
    }
}
