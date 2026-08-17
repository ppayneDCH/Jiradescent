import type { Repository } from './vendor/git.js';
import { isIgnorableForCheckout } from './status.js';
import { resolveStartRef } from './naming.js';

/** Structural subset of a discovered repo, so this module stays vscode-free
 *  and therefore unit-testable. `DiscoveredRepo` satisfies it. */
export interface RepoHandle {
  key: string;
  repository: Repository;
}

export interface DirtyReport {
  repoKey: string;
  staged: number;
  unstaged: number;
  merging: number;
}

/**
 * Report uncommitted work that would make a checkout unsafe.
 *
 * Untracked and ignored files are excluded unless `blockOnUntracked`: git itself
 * permits a checkout with untracked files present (it refuses only when one
 * would be overwritten), and build output or virtualenvs would otherwise block
 * every checkout permanently.
 */
export function inspectDirty(
  repo: RepoHandle,
  blockOnUntracked: boolean,
): DirtyReport | undefined {
  const state = repo.repository.state;
  const counts = (changes: readonly { status: number }[]): number =>
    changes.filter((c) => blockOnUntracked || !isIgnorableForCheckout(c.status)).length;

  const staged = counts(state.indexChanges);
  const unstaged = counts(state.workingTreeChanges);
  const merging = state.mergeChanges.length;

  if (staged + unstaged + merging === 0) {
    return undefined;
  }
  return { repoKey: repo.key, staged, unstaged, merging };
}

export function describeDirty(report: DirtyReport): string {
  const parts: string[] = [];
  if (report.merging) {
    parts.push(`${report.merging} unresolved merge`);
  }
  if (report.staged) {
    parts.push(`${report.staged} staged`);
  }
  if (report.unstaged) {
    parts.push(`${report.unstaged} unstaged`);
  }
  return `${report.repoKey} (${parts.join(', ')})`;
}

export async function localBranchExists(repo: Repository, name: string): Promise<boolean> {
  const branches = await repo.getBranches({ remote: false });
  return branches.some((b) => b.name === name);
}

/** All refs, used to decide whether a remote-tracking start point is available. */
export async function listRefs(
  repo: Repository,
): Promise<{ name: string; remote?: boolean }[]> {
  const [local, remote] = await Promise.all([
    repo.getBranches({ remote: false }),
    repo.getBranches({ remote: true }),
  ]);
  return [
    ...local.filter((b) => b.name).map((b) => ({ name: b.name!, remote: false })),
    ...remote.filter((b) => b.name).map((b) => ({ name: b.name!, remote: true })),
  ];
}

export interface CreateBranchRequest {
  repo: RepoHandle;
  branch: string;
  startBranch: string;
}

export interface CreateBranchResult {
  repoKey: string;
  branch: string;
  status: 'created' | 'existed' | 'failed';
  /** The ref the start point was resolved from, for reporting. */
  startRef?: string;
  /** The commit the branch was actually created at. */
  startCommit?: string;
  /** True once the repo is sitting on this branch. */
  checkedOut?: boolean;
  error?: string;
  warning?: string;
  /** Set when the branch exists but the repo could not be switched to it. */
  checkoutError?: string;
}

/**
 * Fetch, then create one branch from the resolved start point.
 *
 * The fetch is what makes the start point trustworthy — cutting from a local
 * ref that has not been updated produces a branch based on stale history.
 */
export async function createBranch(
  req: CreateBranchRequest,
  opts: { fetch?: boolean; checkout?: boolean } = {},
): Promise<CreateBranchResult> {
  const { fetch: doFetch = true, checkout = true } = opts;
  const { repo, branch, startBranch } = req;
  const base: CreateBranchResult = { repoKey: repo.key, branch, status: 'failed' };

  try {
    if (await localBranchExists(repo.repository, branch)) {
      // Already there: still switch to it, since the point of the command is to
      // leave you working on this ticket's branch.
      return await withCheckout(repo, { ...base, status: 'existed' }, checkout);
    }

    let warning: string | undefined;
    if (doFetch) {
      try {
        await repo.repository.fetch();
      } catch (err) {
        // A missing remote or offline machine should not block local branching;
        // the start ref just resolves to whatever is already on disk.
        warning = `fetch failed (${err instanceof Error ? err.message : String(err)}), used local refs`;
      }
    }

    const created = await createFrom(repo, branch, startBranch, { ...base, warning });
    return created.status === 'created' ? await withCheckout(repo, created, checkout) : created;
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) };
  }
}

async function createFrom(
  repo: RepoHandle,
  branch: string,
  startBranch: string,
  base: CreateBranchResult,
): Promise<CreateBranchResult> {
  const refs = await listRefs(repo.repository);
  const startRef = resolveStartRef(startBranch, refs);

  const known =
    refs.some((r) => r.name === startRef) || refs.some((r) => r.name === startBranch);
  if (!known) {
    return {
      ...base,
      error: `start branch "${startBranch}" does not exist in this repo`,
    };
  }

  // Resolve the start point to a commit before creating the branch.
  //
  // `git branch <name> origin/develop` triggers git's `branch.autoSetupMerge`
  // (default: true), which silently sets the new branch's upstream to
  // `origin/develop`. The first push then targets `develop` itself rather than a
  // new remote branch — which a protected branch correctly rejects, and which
  // would be far worse on an unprotected one. Creating from a bare commit hash
  // sets up no tracking, so the first push publishes `origin/<name>` instead.
  let startCommit: string;
  try {
    const commit = await repo.repository.getCommit(startRef);
    startCommit = commit.hash;
  } catch (err) {
    return {
      ...base,
      error:
        `could not resolve "${startRef}" to a commit ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    };
  }

  await repo.repository.createBranch(branch, false, startCommit);
  return { ...base, status: 'created', startRef, startCommit };
}

/**
 * Switch the repo onto the branch.
 *
 * Kept separate from creation so a checkout failure never makes a successfully
 * created branch look like a failure — git legitimately refuses when local
 * changes would be overwritten, and the branch still exists and is still worth
 * mapping.
 */
async function withCheckout(
  repo: RepoHandle,
  result: CreateBranchResult,
  checkout: boolean,
): Promise<CreateBranchResult> {
  if (!checkout) {
    return result;
  }
  if (repo.repository.state.HEAD?.name === result.branch) {
    return { ...result, checkedOut: true };
  }
  try {
    await repo.repository.checkout(result.branch);
    return { ...result, checkedOut: true };
  } catch (err) {
    return {
      ...result,
      checkedOut: false,
      checkoutError: err instanceof Error ? err.message.split('\n')[0] : String(err),
    };
  }
}
