import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/** One parsed operation of a Codex-style patch. Parsing is intentionally
 * separate from applying: the permission layer only needs the affected paths
 * and operation kinds before any DSH tool performs a side effect. */
export interface PatchOperation {
  readonly kind: 'add' | 'update' | 'delete';
  readonly path: string;
  readonly moveTo: string | null;
  /** Each hunk contains its context/add/remove lines in patch order. */
  readonly hunks: readonly (readonly string[])[];
  readonly line: number;
}

export interface PatchAdmissionRequest {
  readonly patch: string;
  readonly workspaceRoot: string;
  /** Workspace-relative files the approved Task may modify. Omitted keeps the
   * historical workspace-wide write grant. */
  readonly allowedWritePaths?: readonly string[] | undefined;
  readonly allowedCreatePaths?: readonly string[] | undefined;
}

export type PatchAdmission =
  | { readonly ok: true; readonly operations: readonly PatchOperation[] }
  | { readonly ok: false; readonly code: string; readonly reason: string };

function reject(code: string, reason: string): PatchAdmission {
  return { ok: false, code, reason };
}

function normalizeRelative(raw: string): string | null {
  const value = raw.trim().replace(/\\/g, '/');
  if (!value || value.length > 512 || /[\0\r\n]/.test(value)) return null;
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.startsWith('/')) return null;
  return value;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate).toLowerCase();
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`));
}

/** Canonicalizes existing ancestors so a symlinked directory cannot redirect a
 * write outside the authorized workspace. */
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : resolve(canonical(parent), relative(parent, path));
}

/** Parses only the strict Codex patch grammar emitted by DSH apply_patch. It is
 * not a text replacement engine: hunk application remains DSH's responsibility. */
export function parseCodexPatch(patch: string): { operations: readonly PatchOperation[] } | { error: string } {
  if (typeof patch !== 'string' || !patch.trim()) return { error: 'Patch input is empty' };
  const lines = patch.replace(/\r\n?/g, '\n').split('\n');
  const trimmed = lines.map(line => line.trim());
  const begin = trimmed.indexOf('*** Begin Patch');
  if (begin < 0) return { error: 'Patch must start with *** Begin Patch' };
  const end = trimmed.lastIndexOf('*** End Patch');
  if (end < begin) return { error: 'Patch must end with *** End Patch' };
  const operations: { kind: PatchOperation['kind']; path: string; moveTo: string | null; hunks: string[][]; line: number }[] = [];
  let current: (typeof operations)[number] | null = null;
  let hunk: string[] | null = null;
  const finishHunk = () => {
    if (!current || !hunk) return;
    if (hunk.length) current.hunks.push(hunk);
    hunk = null;
  };
  for (let index = begin + 1; index < end; index++) {
    const raw = lines[index]!, body = trimmed[index]!;
    if (!body) {
      if (current && hunk) hunk.push('');
      continue;
    }
    const add = /^\*\*\* Add File: (.+)$/.exec(body);
    const update = /^\*\*\* Update File: (.+)$/.exec(body);
    const remove = /^\*\*\* Delete File: (.+)$/.exec(body);
    const move = /^\*\*\* Move to: (.+)$/.exec(body);
    if (add || update || remove) {
      finishHunk();
      const kind = add ? 'add' : update ? 'update' : 'delete';
      current = { kind, path: (add ?? update ?? remove)![1]!.trim(), moveTo: null, hunks: [], line: index + 1 };
      operations.push(current);
      continue;
    }
    if (move) {
      if (!current || current.kind !== 'update' || current.hunks.length || hunk) return { error: `Move to is only valid after an Update File header (line ${index + 1})` };
      current.moveTo = move[1]!.trim();
      continue;
    }
    if (body.startsWith('@@') || body === '*** End of File') {
      finishHunk();
      if (current && body.startsWith('@@')) hunk = [];
      continue;
    }
    if (!current) return { error: `Content outside a file operation (line ${index + 1})` };
    if (current.kind === 'add') {
      if (raw[0] !== '+') return { error: `Added file content must start with + (line ${index + 1})` };
      if (!hunk) hunk = [];
      hunk.push(raw);
      continue;
    }
    if (current.kind !== 'update') return { error: `Only update hunks accept content (line ${index + 1})` };
    if (!hunk) return { error: `Hunk content must follow @@ or an Update File header (line ${index + 1})` };
    const marker = raw[0];
    if (![' ', '+', '-'].includes(marker ?? '')) {
      if (body.startsWith('\\')) continue;
      return { error: `Invalid hunk line prefix at line ${index + 1}` };
    }
    hunk.push(raw);
  }
  finishHunk();
  if (!operations.length) return { operations: [] };
  for (const operation of operations) {
    if (operation.kind === 'update' && operation.hunks.length === 0)
      return { error: `Update operation for ${operation.path} has no hunks` };
    if (operation.moveTo && operation.hunks.length === 0)
      return { error: `Move operation for ${operation.path} has no hunks` };
  }
  return { operations };
}

function countOccurrences(haystack: readonly string[], needle: readonly string[], trim: boolean): number {
  if (!needle.length || needle.length > haystack.length) return 0;
  const normalize = (value: string) => trim ? value.trimEnd() : value;
  const target = needle.map(normalize);
  let count = 0;
  for (let start = 0; start + target.length <= haystack.length; start++) {
    let matched = true;
    for (let offset = 0; offset < target.length; offset++)
      if (normalize(haystack[start + offset]!) !== target[offset]) { matched = false; break; }
    if (matched) count++;
  }
  return count;
}

/** Whole-patch admission before any side effect. It reuses the same path
 * canonicalization as the generic DSH write policy. Creation is opt-in. */
export function admitPatch(input: PatchAdmissionRequest): PatchAdmission {
  const parsed = parseCodexPatch(input.patch);
  if ('error' in parsed) return reject('PATCH_SYNTAX', parsed.error);
  if (!parsed.operations.length) return reject('PATCH_EMPTY', 'Patch contains no operations');
  const root = canonical(resolve(input.workspaceRoot));
  const allowed = input.allowedWritePaths?.map(path => canonical(resolve(root, path))) ?? null;
  for (const operation of parsed.operations) {
    if (operation.kind === 'delete' || (operation.kind === 'add' && !input.allowedCreatePaths?.length))
      return reject('PATCH_OPERATION_DENIED', `${operation.kind} operations are not approved; only Update File is allowed`);
    if (operation.moveTo) return reject('PATCH_OPERATION_DENIED', `Move operations are not approved (${operation.path})`);
    // Models routinely echo a path the way the tool reported it, which can be an
    // absolute path inside the workspace. What bounds the write is the approved set,
    // not the spelling, so a path inside the root is normalized instead of refused.
    const absoluteTarget = isAbsolute(operation.path) ? canonical(resolve(operation.path)) : null;
    const relativePath = normalizeRelative(operation.path)
      ?? (absoluteTarget && inside(root, absoluteTarget) ? normalizeRelative(relative(root, absoluteTarget)) : null);
    if (!relativePath) return reject('PATCH_PATH_DENIED', `Patch path must stay inside the workspace: ${operation.path}`);
    const target = absoluteTarget ?? resolve(root, relativePath);
    if (!inside(root, target)) return reject('PATCH_PATH_DENIED', `Patch path escapes the workspace: ${operation.path}`);
    if (allowed && !allowed.some(path => target.toLowerCase() === path.toLowerCase()))
      return reject('PATCH_PATH_DENIED', `Patch path is outside the approved output files: ${operation.path}`);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (operation.kind === 'add') {
      const dest = relative(root, target).split(sep).join('/');
      if (stat || !allowed || !input.allowedCreatePaths?.includes(dest) || !operation.hunks.length)
        return reject('PATCH_OPERATION_DENIED', `Creation requires an approved absent output: ${operation.path}`);
      continue;
    }
    if (!stat) return reject('PATCH_TARGET_MISSING', `Update target does not exist: ${operation.path}`);
    if (stat.isSymbolicLink()) return reject('PATCH_PATH_DENIED', `Patch target is a symbolic link: ${operation.path}`);
    if (!stat.isFile()) return reject('PATCH_TARGET_NOT_FILE', `Update target is not a regular file: ${operation.path}`);
    if (stat.size > 2 * 1024 * 1024) return reject('PATCH_TARGET_TOO_LARGE', `Update target exceeds the bounded review size: ${operation.path}`);
    const source = readFileSync(target, 'utf8').replace(/\r\n?/g, '\n').split('\n');
    for (const hunk of operation.hunks) {
      const oldLines = hunk.filter(line => line === '' || line.startsWith(' ') || line.startsWith('-')).map(line => line === '' ? '' : line.slice(1));
      if (!oldLines.length) continue;
      const exact = countOccurrences(source, oldLines, false), tolerant = countOccurrences(source, oldLines, true);
      if (exact > 1 || tolerant > 1)
        return reject('PATCH_AMBIGUOUS_HUNK', `Hunk for ${operation.path} matches more than one location; add surrounding context so it is unique`);
    }
  }
  return { ok: true, operations: parsed.operations };
}

export function patchAdmissionReason(admission: Extract<PatchAdmission, { ok: false }>): string {
  return `${admission.code}: ${admission.reason}`;
}
