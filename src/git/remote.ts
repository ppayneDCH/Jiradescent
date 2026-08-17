/** Turning git remote URLs into web URLs. No vscode or git dependency. */

export interface ParsedRemote {
  host: string;
  owner: string;
  repo: string;
}

/**
 * Parse a git remote URL into host/owner/repo.
 *
 * Handles the three forms a remote realistically takes: SCP-style SSH
 * (`git@host:owner/repo.git`), SSH URL (`ssh://git@host/owner/repo.git`), and
 * HTTPS. Returns undefined rather than guessing when the shape is unfamiliar.
 */
export function parseRemote(url: string): ParsedRemote | undefined {
  const trimmed = url.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  if (!trimmed) {
    return undefined;
  }

  // SCP-style: git@github.com:owner/repo — note the colon, which is not a port.
  const scp = /^(?:([^@/]+)@)?([^:/]+):(?!\d)(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    return split(scp[2], scp[3]);
  }

  try {
    const u = new URL(trimmed);
    return split(u.host, u.pathname.replace(/^\/+/, ''));
  } catch {
    return undefined;
  }
}

function split(host: string, path: string): ParsedRemote | undefined {
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 2 || !host) {
    return undefined;
  }
  // Everything before the last segment is the owner, so GitLab subgroups
  // (group/subgroup/repo) survive intact.
  return {
    host: host.replace(/:\d+$/, ''),
    owner: parts.slice(0, -1).join('/'),
    repo: parts[parts.length - 1],
  };
}

export function isGitHub(remote: ParsedRemote): boolean {
  return remote.host === 'github.com' || remote.host.endsWith('.github.com');
}

/** Encode a branch for a URL path, leaving the slashes in `feat/devt-1` intact. */
function encodeBranch(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/');
}

function base(remote: ParsedRemote): string {
  return `https://${remote.host}/${remote.owner}/${remote.repo}`;
}

/** Web page for a branch's file tree. */
export function branchUrl(remote: ParsedRemote, branch: string): string | undefined {
  if (!isGitHub(remote)) {
    return undefined;
  }
  return `${base(remote)}/tree/${encodeBranch(branch)}`;
}

/**
 * The "open a pull request" page, pre-filled.
 *
 * `expand=1` makes GitHub open the PR form itself rather than the plain compare
 * view, so the page lands ready to submit.
 */
export function pullRequestUrl(
  remote: ParsedRemote,
  baseBranch: string,
  branch: string,
): string | undefined {
  if (!isGitHub(remote)) {
    return undefined;
  }
  return `${base(remote)}/compare/${encodeBranch(baseBranch)}...${encodeBranch(branch)}?expand=1`;
}
