import { createHash } from 'node:crypto';

/** Content identity for files that cross Git worktrees.
 *
 * A file's bytes on disk depend on the checkout's line-ending policy
 * (`core.autocrlf`), but its identity in an approved baseline must not. Hashing a
 * canonical LF form keeps an approved artifact hash valid in every worktree; binary
 * content (detected by a NUL byte) is hashed exactly as stored.
 */
export function contentHash(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes);
  if (buffer.includes(0)) return createHash('sha256').update(buffer).digest('hex');
  return createHash('sha256').update(Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')).digest('hex');
}