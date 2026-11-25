import { isAbsolute, resolve, relative, parse, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstatSync, realpathSync, openSync, fstatSync, closeSync, readSync, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { ensure } from '../../domain/errors.js';
import { Key, Id } from '../../domain/models.js';
import type { WorkspaceAccess } from '../../ports/agent-adapter.js';
export class LocalWorkspaces implements WorkspaceAccess {
    private readonly roots = new Map<string, {
        root: string;
        projects: readonly string[];
    }>();
    register(alias: string, root: string, projectIds: readonly string[]) {
        Key.parse(alias);
        projectIds.forEach(id => Id.parse(id));
        ensure(!this.roots.has(alias) && isAbsolute(root), 'INVALID_WORKSPACE', 'Workspace alias must be unique and root absolute');
        const canonical = resolve(root);
        this.noLinks(canonical);
        ensure(lstatSync(canonical).isDirectory() && realpathSync(canonical).toLowerCase() === canonical.toLowerCase(), 'UNSAFE_WORKSPACE', 'Workspace must be a canonical directory');
        this.roots.set(alias, { root: canonical, projects: [...projectIds] });
    }
    private noLinks(path: string) {
        let current = parse(path).root;
        for (const part of path.slice(current.length).split(/[\\/]/).filter(Boolean)) {
            current = join(current, part);
            ensure(!lstatSync(current).isSymbolicLink(), 'UNSAFE_WORKSPACE', 'Workspace path contains a link');
        }
    }
    authorize(projectId: string, alias: string) { Id.parse(projectId); Key.parse(alias); const root = this.roots.get(alias); ensure(root && root.projects.includes(projectId), 'UNAUTHORIZED_WORKSPACE', 'Project is not authorized for this workspace'); this.noLinks(root.root); return root.root; }
    readArtifact(projectId: string, alias: string, uri: string, claimedHash: string | null) {
        const root = this.authorize(projectId, alias), url = new URL(uri);
        ensure(url.protocol === 'file:' && !url.host && !url.search && !url.hash, 'UNSAFE_ARTIFACT', 'Only unqualified local file URIs allowed');
        const path = resolve(fileURLToPath(url)), rel = relative(root, path);
        ensure(rel !== '' && !rel.startsWith('..') && !isAbsolute(rel), 'UNSAFE_ARTIFACT', 'Artifact outside authorized workspace');
        this.noLinks(path);
        const before = lstatSync(path);
        ensure(before.isFile() && before.size <= 1048576, 'UNSAFE_ARTIFACT', 'Artifact must be a bounded regular JSON file');
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let bytes: Buffer;
        try {
            const opened = fstatSync(fd);
            ensure(opened.size === before.size && opened.ino === before.ino && opened.dev === before.dev, 'UNSAFE_ARTIFACT', 'Artifact identity changed');
            bytes = Buffer.alloc(opened.size);
            let offset = 0;
            while (offset < bytes.length) {
                const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
                ensure(n > 0, 'UNSAFE_ARTIFACT', 'Artifact truncated');
                offset += n;
            }
            const after = fstatSync(fd);
            ensure(after.size === opened.size && after.mtimeMs === opened.mtimeMs, 'UNSAFE_ARTIFACT', 'Artifact changed while reading');
        }
        finally {
            closeSync(fd);
        }
        const hash = createHash('sha256').update(bytes).digest('hex');
        ensure(!claimedHash || claimedHash === hash, 'ARTIFACT_HASH_MISMATCH', 'Agent artifact hash differs from runtime observation');
        return { content: JSON.parse(bytes.toString('utf8')) as unknown, contentHash: hash, name: basename(path) };
    }
    readExpectedArtifact(projectId: string, alias: string, relativePath: string) {
        const root = this.authorize(projectId, alias);
        ensure(typeof relativePath === 'string' && relativePath.length > 0 && !isAbsolute(relativePath), 'UNSAFE_ARTIFACT', 'Expected artifact path must be relative');
        const parts = relativePath.split(/[\\/]/);
        ensure(parts.every(part => part && part !== '.' && part !== '..'), 'UNSAFE_ARTIFACT', 'Expected artifact path is invalid');
        const path = resolve(root, ...parts), rel = relative(root, path);
        ensure(rel !== '' && !rel.startsWith('..') && !isAbsolute(rel), 'UNSAFE_ARTIFACT', 'Artifact outside authorized workspace');
        this.noLinks(path);
        const before = lstatSync(path);
        ensure(before.isFile() && before.size <= 1048576, 'UNSAFE_ARTIFACT', 'Expected artifact must be a bounded regular file');
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let bytes: Buffer;
        try {
            const opened = fstatSync(fd);
            ensure(opened.size === before.size && opened.ino === before.ino && opened.dev === before.dev, 'UNSAFE_ARTIFACT', 'Artifact identity changed');
            bytes = Buffer.alloc(opened.size);
            let offset = 0;
            while (offset < bytes.length) {
                const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
                ensure(n > 0, 'UNSAFE_ARTIFACT', 'Artifact truncated');
                offset += n;
            }
            const after = fstatSync(fd);
            ensure(after.size === opened.size && after.mtimeMs === opened.mtimeMs, 'UNSAFE_ARTIFACT', 'Artifact changed while reading');
        }
        finally {
            closeSync(fd);
        }
        const hash = createHash('sha256').update(bytes).digest('hex');
        return { content: bytes.toString('utf8'), contentHash: hash, name: parts.join('/') };
    }
}
