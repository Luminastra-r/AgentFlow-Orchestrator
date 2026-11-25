import { execFileSync } from 'node:child_process';
import { isAbsolute, relative, resolve, sep, parse, join } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';

export interface WorkspaceIsolationContract {
  projectId: string; taskId: string; attemptId: string; workspaceId: string;
  repositoryIdentity: string; repositoryRoot: string; baseCommit: string; branchReference: string;
  worktreePath: string; expectedModifiedPaths: readonly string[] | null; protectedPaths: readonly string[];
  executionOwner: string; buildOutputScope: string | null; dependencyCacheScope: string | null;
  integrationTargetReference: string; sharedResources?: readonly string[]; pendingDependencies?: readonly string[];
  /** Set only by the trusted Worktree service for a settled, re-authorized retry
   * whose unaccepted files are intentionally retained for overwrite. */
  allowUncommitted?: boolean;
}
export type ParallelDecision = 'PARALLEL_ELIGIBLE' | 'SERIAL_REQUIRED' | 'INTEGRATION_REQUIRED' | 'UNKNOWN';
export interface Diagnostic { decision: ParallelDecision; reasons: string[] }
const normalized = (p: string) => p.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
const overlaps = (a: string, b: string) => { a = normalized(a); b = normalized(b); return a === b || a.startsWith(b + '/') || b.startsWith(a + '/'); };
export function assessParallel(a: WorkspaceIsolationContract, b: WorkspaceIsolationContract): Diagnostic {
  const reasons: string[] = [];
  if (!a.expectedModifiedPaths?.length || !b.expectedModifiedPaths?.length || !a.sharedResources || !b.sharedResources || !a.pendingDependencies || !b.pendingDependencies || !a.buildOutputScope || !b.buildOutputScope || !a.dependencyCacheScope || !b.dependencyCacheScope || !a.repositoryIdentity || !b.repositoryIdentity) return { decision: 'UNKNOWN', reasons: ['Incomplete workspace scope or identity'] };
  if ([...a.expectedModifiedPaths, ...b.expectedModifiedPaths].some(p => isAbsolute(p) || normalized(p).split('/').includes('..'))) return { decision: 'UNKNOWN', reasons: ['Invalid declared modification path'] };
  if (a.expectedModifiedPaths.some(p => a.protectedPaths.some(q => overlaps(p,q))) || b.expectedModifiedPaths.some(p => b.protectedPaths.some(q => overlaps(p,q)))) return { decision: 'SERIAL_REQUIRED', reasons: ['Declared modification touches a protected path'] };
  if (a.repositoryIdentity !== b.repositoryIdentity) return { decision: 'UNKNOWN', reasons: ['Repository identities differ'] };
  if (a.branchReference === b.branchReference || overlaps(a.worktreePath, b.worktreePath)) reasons.push('Shared branch or worktree');
  if (overlaps(a.buildOutputScope, b.buildOutputScope) || overlaps(a.dependencyCacheScope, b.dependencyCacheScope)) reasons.push('Shared build output or dependency cache');
  if (a.expectedModifiedPaths.some(x => b.expectedModifiedPaths!.some(y => overlaps(x,y)))) reasons.push('Overlapping modified paths');
  if ([...a.expectedModifiedPaths,...b.expectedModifiedPaths].some(x => /(^|\/)(migrations?|schema|package(-lock)?\.json|tsconfig[^/]*)/i.test(normalized(x)))) reasons.push('Shared schema, migration, or configuration needs coordination');
  if ((a.sharedResources ?? []).some(x => (b.sharedResources ?? []).includes(x))) reasons.push('Shared repository resource');
  if (reasons.length) return {decision:'SERIAL_REQUIRED',reasons};
  if (a.baseCommit !== b.baseCommit || (a.pendingDependencies?.length ?? 0) > 0 || (b.pendingDependencies?.length ?? 0) > 0) return {decision:'INTEGRATION_REQUIRED',reasons:['Different base or unmerged dependency requires integration']};
  return {decision:'PARALLEL_ELIGIBLE',reasons:['Declared scopes are disjoint; integration remains required before acceptance']};
}
export interface PreflightResult { status: 'READY' | 'BLOCKED' | 'UNKNOWN' | 'NOT_AVAILABLE'; reasons: string[]; repositoryRoot?: string; head?: string; branch?: string }
function noLinkedAncestors(path: string): boolean {
  let current = parse(resolve(path)).root;
  for (const part of resolve(path).slice(current.length).split(/[\\\\/]/).filter(Boolean)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return false; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      return false;
    }
  }
  return true;
}
export function preflightWorkspace(c: WorkspaceIsolationContract, allowedRoot: string): PreflightResult {
  if (!isAbsolute(allowedRoot) || !isAbsolute(c.worktreePath) || !isAbsolute(c.repositoryRoot)) return {status:'BLOCKED',reasons:['Paths must be absolute']};
  const rel = relative(resolve(allowedRoot), resolve(c.worktreePath));
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return {status:'BLOCKED',reasons:['Worktree path outside allowed root']};
  if (![allowedRoot,c.worktreePath,c.repositoryRoot].every(noLinkedAncestors)) return {status:'BLOCKED',reasons:['Path contains a link or cannot be inspected']};
  if (!c.baseCommit || !c.repositoryIdentity || !c.branchReference) return {status:'UNKNOWN',reasons:['Workspace identity incomplete']};
  const git = (...args: string[]) => execFileSync('git', ['-C', c.repositoryRoot, ...args], {encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout:5000}).trim();
  let root: string;
  try { root = git('rev-parse','--show-toplevel'); } catch { return {status:'NOT_AVAILABLE',reasons:['Git executable or repository unavailable']}; }
  try {
    const head = git('rev-parse','HEAD'), branch = git('symbolic-ref','--quiet','--short','HEAD');
    const dirty = git('status','--porcelain=v1','--untracked-files=all');
    const reasons: string[] = [];
    // Identity is the canonical Git common directory, not a caller-defined label.
    const common = realpathSync(resolve(c.repositoryRoot, git('rev-parse','--git-common-dir')));
    if (!isAbsolute(c.repositoryIdentity) || normalized(realpathSync(c.repositoryIdentity)) !== normalized(common)) return {status:'UNKNOWN', reasons:['Repository identity cannot be verified against Git common directory'], repositoryRoot:root};
    if (normalized(realpathSync(root)) !== normalized(realpathSync(c.repositoryRoot))) reasons.push('Repository canonical root mismatch');
    if (normalized(resolve(root)) !== normalized(resolve(c.repositoryRoot))) reasons.push('Repository root mismatch');
    if (head !== c.baseCommit) reasons.push('Base commit mismatch');
    if (branch !== c.branchReference) reasons.push('Branch mismatch');
    if (dirty && !c.allowUncommitted) reasons.push('Workspace contains uncommitted changes');
    const worktrees = git('worktree','list','--porcelain').split(/\r?\n\r?\n/).map(block => {
      const lines = block.split(/\r?\n/);
      return { path: lines.find(line => line.startsWith('worktree '))?.slice(9), branch: lines.find(line => line.startsWith('branch '))?.slice(7) };
    });
    const target = worktrees.find(w => w.path && normalized(resolve(w.path)) === normalized(resolve(c.worktreePath)));
    const branchOwner = worktrees.find(w => w.branch === 'refs/heads/' + c.branchReference);
    if (branchOwner && (!target || target !== branchOwner)) reasons.push('Branch is checked out in another worktree');
    if (target && target.branch !== 'refs/heads/' + c.branchReference) reasons.push('Target worktree branch mismatch');
    if (!target) reasons.push('Planned target worktree does not yet exist and cannot be verified');
    return {status: reasons.length ? 'BLOCKED' : 'READY', reasons, repositoryRoot: root, head, branch};
  } catch { return {status:'UNKNOWN',reasons:['Git inspection failed or branch identity unavailable'], repositoryRoot:root}; }
}




